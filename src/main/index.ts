import { app, BrowserWindow, ipcMain, dialog, Menu, shell, Notification } from 'electron'
import { autoUpdater } from 'electron-updater'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'fs'
import { z } from 'zod'
import type {
  AppConfig,
  OpenFileArgs,
  OpenResult,
  PrintPdfArgs,
  PrintReceiptArgs,
  PrintResult,
  SaveFileArgs,
  SaveResult,
  UpdateStatus,
  ZkTecoEnrollCheckResult,
  ZkTecoServiceResult,
  ZkTecoStatus
} from '@shared/ipc'
import { receiptPageSize } from '@shared/ipc'
import { ZkTecoBridgeManager } from './zkteco'

const isDev = !!process.env['ELECTRON_RENDERER_URL']
const RENDERER_URL = process.env['ELECTRON_RENDERER_URL'] || ''
const APP_ID = 'com.sushirolls.pos'
const PRINT_TIMEOUT_MS = 15_000

if (isDev && process.env['SUSHI_CDP_PORT']) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env['SUSHI_CDP_PORT'])
}

let mainWindow: BrowserWindow | null = null
let kdsWindow: BrowserWindow | null = null

const zktecoBridge = new ZkTecoBridgeManager((status) => {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getAllWindows()[0]
  if (win && !win.isDestroyed()) win.webContents.send('zkteco:status', status)
})

// Bootstrap coordinates only. Printer/receipt/session/language settings live in
// the Supabase `settings` table; keeping dead copies here created a false
// second source of truth.
const configSchema = z.object({
  supabaseUrl: z.string().url().max(300),
  supabaseAnonKey: z.string().max(4000)
})

const printArgsSchema = z.object({
  html: z.string().min(20).max(6_000_000),
  deviceName: z.string().max(300).nullable().optional(),
  silent: z.boolean().optional(),
  widthMm: z.union([z.literal(58), z.literal(80)]).optional()
})

const pdfArgsSchema = z.object({
  html: z.string().min(20).max(6_000_000),
  fileName: z.string().max(200).optional()
})

const saveFileSchema = z.object({
  dataBase64: z.string().min(1).max(60_000_000),
  fileName: z.string().min(1).max(250),
  filters: z
    .array(z.object({ name: z.string().max(100), extensions: z.array(z.string().max(10)).max(10) }))
    .max(10)
    .optional()
})

const openFileSchema = z.object({
  filters: z
    .array(z.object({ name: z.string().max(100), extensions: z.array(z.string().max(10)).max(10) }))
    .max(10)
    .optional()
})

const zktecoConfigureSchema = z.object({
  supabaseUrl: z.string().url().max(300),
  deviceToken: z.string().min(32).max(512),
  timezone: z.string().min(1).max(64),
  accessToken: z.string().min(1).max(4000)
})

const zktecoServiceSchema = z.object({
  action: z.enum(['install', 'start', 'stop', 'remove', 'agent-install', 'agent-remove']),
  accessToken: z.string().min(1).max(4000)
})

const zktecoEnrollSchema = z.object({
  deviceUserId: z.string().regex(/^\d{1,24}$/),
  name: z.string().min(1).max(100),
  timeoutSeconds: z.number().int().min(5).max(300).optional(),
  // Without this flag the bridge runs a blocking enroll instead of the watch
  // enrollment the live flow streams status for — zod silently stripped it.
  watchOnly: z.boolean().optional(),
  accessToken: z.string().min(1).max(4000)
})

const zktecoCheckSchema = z.object({
  commandId: z.string().min(1).max(200),
  accessToken: z.string().min(1).max(4000)
})

function configPath(): string {
  return join(app.getPath('userData'), 'config.json')
}

function readConfig(): AppConfig | null {
  try {
    const file = configPath()
    if (!existsSync(file)) return null
    const parsed = configSchema.safeParse(JSON.parse(readFileSync(file, 'utf-8')))
    return parsed.success ? (parsed.data as AppConfig) : null
  } catch {
    return null
  }
}

function writeConfig(config: AppConfig): void {
  const dir = app.getPath('userData')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(configPath(), JSON.stringify(config, null, 2), 'utf-8')
}

/** Buffer.from silently ignores invalid base64; reject it before writing files. */
function decodeBase64Strict(value: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return null
  const decoded = Buffer.from(value, 'base64')
  return decoded.toString('base64') === value ? decoded : null
}

function resourcePath(name: string): string {
  return join(app.getAppPath(), 'resources', name)
}

function activeWindow(): BrowserWindow | undefined {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getAllWindows()[0]
  return win && !win.isDestroyed() ? win : undefined
}

async function showSave(options: Electron.SaveDialogOptions): Promise<Electron.SaveDialogReturnValue> {
  const win = activeWindow()
  return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)
}

async function showOpen(options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> {
  const win = activeWindow()
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)
}

function createWindow(hashRoute = ''): BrowserWindow {
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    backgroundColor: '#050506',
    autoHideMenuBar: true,
    icon: existsSync(resourcePath('icon.png')) ? resourcePath('icon.png') : undefined,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#050506', symbolColor: '#F7F7F5', height: 38 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  })

  win.once('ready-to-show', () => win.show())

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url).catch((err) => console.error('[openExternal]', err))
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    const rendererFileUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href
    const allowed = isDev
      ? url.startsWith(RENDERER_URL)
      : url === rendererFileUrl || url.startsWith(`${rendererFileUrl}#`)
    if (!allowed) {
      event.preventDefault()
      if (url.startsWith('https://')) void shell.openExternal(url).catch((err) => console.error('[openExternal]', err))
    }
  })

  if (isDev) {
    win.loadURL(`${RENDERER_URL}${hashRoute ? `#${hashRoute}` : ''}`)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), hashRoute ? { hash: hashRoute } : undefined)
  }

  return win
}

function openHidden(): BrowserWindow {
  const win = new BrowserWindow({
    show: false,
    width: 360,
    height: 800,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      offscreen: false
    }
  })
  // These windows render HTML supplied by the renderer. Keep them on the
  // single data: document we load: deny popups and any later navigation so a
  // malicious markup payload cannot turn a print window into a live browser.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('data:text/html;')) event.preventDefault()
  })
  return win
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function loadHtml(win: BrowserWindow, html: string): Promise<void> {
  // Print windows render untrusted-ish order data as HTML. They have no Node
  // access, but a CSP still stops any injected inline script from running.
  const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; media-src data:">'
  const guarded = /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (match) => `${match}${csp}`)
    : `${csp}${html}`
  const dataUrl = 'data:text/html;charset=utf-8;base64,' + Buffer.from(guarded, 'utf-8').toString('base64')
  await win.loadURL(dataUrl)
  await win.webContents
    .executeJavaScript(`
      (async () => {
        if (document.fonts) {
          await document.fonts.ready
        }
        await new Promise<void>((resolve) => {
          const images = Array.from(document.images)
          if (!images.length) {
            return resolve()
          }
          const tick = () => {
            const ready = images.every((img) => img.complete && img.naturalWidth > 0 && img.naturalHeight > 0)
            if (ready) {
              return resolve()
            }
            requestAnimationFrame(tick)
          }
          tick()
          setTimeout(resolve, 5000)
        })
      })();
    `)
    .catch(() => true)
}

ipcMain.handle('zkteco:status', (): ZkTecoStatus => zktecoBridge.getStatus())

ipcMain.handle('zkteco:health', async (): Promise<ZkTecoStatus> => zktecoBridge.health())

ipcMain.handle('zkteco:configure', async (_e, raw): Promise<ZkTecoServiceResult> => {
  const parsed = zktecoConfigureSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'INVALID_ARGS' }
  if (!await zktecoBridge.authorize(parsed.data.accessToken)) return { ok: false, error: 'FORBIDDEN' }
  return zktecoBridge.configure(parsed.data.supabaseUrl, parsed.data.deviceToken, parsed.data.timezone)
})

ipcMain.handle('zkteco:enroll', async (_e, raw) => {
  const parsed = zktecoEnrollSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'INVALID_ARGS' }
  return zktecoBridge.enroll(parsed.data)
})

ipcMain.handle('zkteco:check-enrollment', async (_e, raw): Promise<ZkTecoEnrollCheckResult> => {
  const parsed = zktecoCheckSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'INVALID_ARGS' }
  if (!await zktecoBridge.authorize(parsed.data.accessToken)) return { ok: false, error: 'FORBIDDEN' }
  return zktecoBridge.checkEnrollment(parsed.data.commandId)
})

ipcMain.handle('zkteco:service', async (_e, raw): Promise<ZkTecoServiceResult> => {
  const parsed = zktecoServiceSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'INVALID_ARGS' }
  return zktecoBridge.service(parsed.data.action, parsed.data.accessToken)
})

ipcMain.handle('config:get', (): AppConfig | null => readConfig())

ipcMain.handle('config:set', (_e, raw): { ok: boolean; error?: string } => {
  const parsed = configSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'INVALID_CONFIG' }
  try {
    writeConfig(parsed.data as AppConfig)
    return { ok: true }
  } catch (err) {
    console.error('[config:set] write failed', err)
    return { ok: false, error: 'WRITE_FAILED' }
  }
})

ipcMain.handle('print:printers', async (): Promise<string[]> => {
  try {
    const list = await (mainWindow ?? BrowserWindow.getAllWindows()[0])?.webContents.getPrintersAsync()
    return (list ?? []).map((p) => p.name)
  } catch {
    return []
  }
})

ipcMain.handle('print:receipt', async (_e, raw): Promise<PrintResult> => {
  const parsed = printArgsSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'INVALID_ARGS' }
  const args = parsed.data as PrintReceiptArgs
  const win = openHidden()
  try {
    await loadHtml(win, args.html)
    const contentHeightPxRaw = await win.webContents.executeJavaScript(`
      Math.ceil(Math.max(
        document.documentElement.scrollHeight,
        document.body.scrollHeight,
        document.body.getBoundingClientRect().height,
        document.documentElement.getBoundingClientRect().height
      ))
    `) as number
    const contentHeightPx = Number.isFinite(contentHeightPxRaw) ? contentHeightPxRaw : 0
    const pageSize = receiptPageSize(args.widthMm, contentHeightPx)
    const silent = args.silent ?? !!args.deviceName
    if (!silent) {
      win.show()
      win.focus()
    }
    const result = await new Promise<PrintResult>((resolve) => {
      // A hung spooler must not leave the renderer waiting forever (the POS
      // checkout stays busy until this IPC settles).
      const timer = setTimeout(() => resolve({ ok: false, error: 'PRINT_TIMEOUT' }), PRINT_TIMEOUT_MS)
      win.webContents.print(
        {
          silent,
          printBackground: true,
          deviceName: args.deviceName ?? undefined,
          margins: { marginType: 'none' },
          pageSize
        },
        (success, failureReason) => {
          clearTimeout(timer)
          resolve({ ok: success, error: success ? undefined : failureReason })
        }
      )
    })
    return result
  } catch (err) {
    console.error('[print:receipt]', err)
    return { ok: false, error: 'PRINT_FAILED' }
  } finally {
    win.destroy()
  }
})

ipcMain.handle('print:pdf', async (_e, raw): Promise<SaveResult> => {
  const parsed = pdfArgsSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'INVALID_ARGS' }
  const args = parsed.data as PrintPdfArgs
  const win = openHidden()
  try {
    await loadHtml(win, args.html)
    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 }
    })
    const save = await showSave({
      title: 'Save PDF',
      defaultPath: args.fileName ?? 'document.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    })
    if (save.canceled || !save.filePath) return { ok: false, canceled: true }
    writeFileSync(save.filePath, pdf)
    return { ok: true, path: save.filePath }
  } catch (err) {
    console.error('[print:pdf]', err)
    return { ok: false, error: 'PDF_FAILED' }
  } finally {
    win.destroy()
  }
})

ipcMain.handle('file:save', async (_e, raw): Promise<SaveResult> => {
  const parsed = saveFileSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'INVALID_ARGS' }
  const args = parsed.data as SaveFileArgs
  try {
    const save = await showSave({
      title: 'Save',
      defaultPath: args.fileName,
      filters: args.filters
    })
    if (save.canceled || !save.filePath) return { ok: false, canceled: true }
    const decoded = decodeBase64Strict(args.dataBase64)
    if (!decoded) return { ok: false, error: 'INVALID_BASE64' }
    writeFileSync(save.filePath, decoded)
    return { ok: true, path: save.filePath }
  } catch (err) {
    console.error('[file:save]', err)
    return { ok: false, error: 'FILE_SAVE_FAILED' }
  }
})

ipcMain.handle('file:open', async (_e, raw): Promise<OpenResult> => {
  const parsed = openFileSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'INVALID_ARGS' }
  const args = parsed.data as OpenFileArgs
  try {
    const picked = await showOpen({
      title: 'Open',
      properties: ['openFile'],
      filters: args.filters
    })
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true }
    // Cap imports the same way file:save caps exports (60 MB base64 budget):
    // a multi-GB file would otherwise be read into memory and base64-encoded
    // straight through IPC.
    const filePath = picked.filePaths[0]
    if (statSync(filePath).size > 44_000_000) return { ok: false, error: 'FILE_TOO_LARGE' }
    const data = readFileSync(filePath)
    return {
      ok: true,
      name: filePath.split(/[\\/]/).pop(),
      dataBase64: data.toString('base64')
    }
  } catch (err) {
    console.error('[file:open]', err)
    return { ok: false, error: 'FILE_OPEN_FAILED' }
  }
})

ipcMain.handle('app:version', () => app.getVersion())

ipcMain.handle('app:open-kds', (): { ok: boolean } => {
  if (kdsWindow && !kdsWindow.isDestroyed()) {
    kdsWindow.focus()
    return { ok: true }
  }
  kdsWindow = createWindow('/kds')
  kdsWindow.setTitleBarOverlay?.({ color: '#050506', symbolColor: '#F7F7F5', height: 38 })
  kdsWindow.maximize()
  kdsWindow.on('closed', () => (kdsWindow = null))
  return { ok: true }
})

ipcMain.handle('app:open-external', async (_e, url: unknown): Promise<{ ok: boolean }> => {
  if (typeof url === 'string' && url.startsWith('https://')) {
    try {
      await shell.openExternal(url)
      return { ok: true }
    } catch (err) {
      console.error('[openExternal]', err)
      return { ok: false }
    }
  }
  return { ok: false }
})

let updateStatus: UpdateStatus = { state: 'idle', currentVersion: '' }

function setUpdateStatus(next: Partial<UpdateStatus>): void {
  updateStatus = { ...updateStatus, ...next, currentVersion: app.getVersion() }
  const win = mainWindow
  if (win && !win.isDestroyed()) win.webContents.send('updates:status', updateStatus)
}

function checkForUpdates(): void {
  if (!app.isPackaged) {
    setUpdateStatus({ state: 'dev' })
    return
  }
  if (updateStatus.state === 'downloading' || updateStatus.state === 'downloaded') return
  setUpdateStatus({ state: 'checking' })
  void autoUpdater.checkForUpdates().catch((err) => {
    console.error('[updates] check failed', err?.message ?? err)
    setUpdateStatus({ state: 'error' })
  })
}

function setupAutoUpdates(): void {
  setUpdateStatus({ state: app.isPackaged ? 'idle' : 'dev' })
  if (!app.isPackaged) return
  // Download in the background so the existing "install" button has a ready
  // artifact, but NEVER install silently on quit: installing is code execution
  // and must remain an explicit user action. Releases are signed and published
  // as drafts only (see electron-builder.yml + .github/workflows/release.yml).
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.on('checking-for-update', () => setUpdateStatus({ state: 'checking' }))
  autoUpdater.on('update-available', (info) => setUpdateStatus({ state: 'available', version: info.version }))
  autoUpdater.on('download-progress', (p) =>
    setUpdateStatus({
      state: 'downloading',
      percent: Math.round(p.percent),
      bytesPerSecond: Math.round(p.bytesPerSecond),
      transferred: Math.round(p.transferred),
      total: Math.round(p.total)
    })
  )
  autoUpdater.on('update-not-available', () => setUpdateStatus({ state: 'up-to-date' }))
  autoUpdater.on('update-downloaded', (info) => {
    setUpdateStatus({ state: 'downloaded', version: info.version, percent: 100 })
    if (Notification.isSupported()) {
      const notification = new Notification({
        title: 'تحديث SUSHI ROLLS جاهز',
        body: `تم تنزيل الإصدار ${info.version} — أعد تشغيل التطبيق للتثبيت.`,
        icon: existsSync(resourcePath('icon.png')) ? resourcePath('icon.png') : undefined
      })
      notification.on('click', () => {
        const win = activeWindow()
        if (win) {
          if (win.isMinimized()) win.restore()
          win.show()
          win.focus()
        }
      })
      notification.show()
    }
  })
  autoUpdater.on('error', (err) => {
    console.error('[updates]', err?.message ?? err)
    setUpdateStatus({ state: 'error' })
  })
  // A new release used to take up to four hours to be noticed. Fifteen minutes
  // keeps a POS terminal current without hammering the release API.
  setTimeout(checkForUpdates, 3000)
  setInterval(checkForUpdates, 15 * 60 * 1000)
}

ipcMain.handle('updates:state', (): UpdateStatus => updateStatus)
ipcMain.handle('updates:check', (): UpdateStatus => {
  checkForUpdates()
  return updateStatus
})
ipcMain.handle('updates:install', (): { ok: boolean; error?: string } => {
  if (!app.isPackaged) return { ok: false, error: 'DEV' }
  if (updateStatus.state !== 'downloaded') return { ok: false, error: 'NOT_READY' }
  // Silent install avoids a second installer wizard (and its close-app prompt)
  // after the user already confirmed the restart here.
  setImmediate(() => autoUpdater.quitAndInstall(true, true))
  return { ok: true }
})

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = activeWindow()
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })

  app.whenReady().then(() => {
    app.setAppUserModelId(APP_ID)
    if (!isDev) Menu.setApplicationMenu(null)
    mainWindow = createWindow()
    mainWindow.on('closed', () => (mainWindow = null))
    setupAutoUpdates()
    zktecoBridge.start()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow()
        mainWindow.on('closed', () => (mainWindow = null))
      }
    })
  })

  let quitting = false
  app.on('before-quit', () => {
    zktecoBridge.stop()
    if (quitting) return
    quitting = true
    // The NSIS installer waits for this process to exit. If a window or socket
    // teardown stalls, force the exit instead of leaving the installer on its
    // "close the app manually" retry dialog.
    setTimeout(() => app.exit(0), 4000)
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
