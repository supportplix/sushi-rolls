import { app } from 'electron'
import { spawn, execFileSync } from 'child_process'
import { createConnection, Socket } from 'net'
import { createHash, createHmac, randomBytes } from 'crypto'
import { join } from 'path'
import { existsSync, readFileSync, appendFileSync } from 'fs'
import { z } from 'zod'
import type { ZkTecoEnrollArgs, ZkTecoEnrollCheckResult, ZkTecoEnrollResult, ZkTecoServiceResult, ZkTecoStatus } from '@shared/ipc'

const PIPE_NAME = '\\\\.\\pipe\\SushiRolls.ZkTeco'

function diag(message: string): void {
  try {
    appendFileSync(join(app.getPath('userData'), 'zk-diag.log'), `${new Date().toISOString()} ${message}\n`)
  } catch {
    // diagnostics are best-effort
  }
}

type ServiceState = 'running' | 'pending' | 'stopped' | 'absent'

/**
 * The LX15 allows a single SDK handle. When the service exists we normally attach
 * to its pipe instead of spawning a competing bridge.
 */
function serviceState(): ServiceState {
  try {
    const output = execFileSync('sc.exe', ['query', 'SushiRolls.ZkTeco'], { encoding: 'utf8', timeout: 3000 })
    if (/STATE\s*:\s*4\s+RUNNING/.test(output)) return 'running'
    if (/STATE\s*:\s*[2356]\s+/.test(output)) return 'pending'
    return 'stopped'
  } catch {
    return 'absent'
  }
}
const idleStatus: ZkTecoStatus = {
  state: 'idle',
  deviceName: null,
  serialNumber: null,
  firmware: null,
  transport: null,
  comPort: null,
  lastSeenAt: null,
  lastSyncAt: null,
  pendingOutbox: 0,
  message: null,
  enrollmentCommandId: null,
  enrollmentDeviceUserId: null,
  enrollmentStatus: null,
  enrollmentMessage: null,
  enrollmentUpdatedAt: null
}

const statusSchema = z.object({
  state: z.enum(['idle', 'starting', 'connected', 'reconnecting', 'driver-missing', 'device-missing', 'busy', 'error']),
  deviceName: z.string().nullable(),
  serialNumber: z.string().nullable(),
  firmware: z.string().nullable(),
  transport: z.enum(['usb-std', 'virtual-com']).nullable(),
  comPort: z.number().int().nullable(),
  lastSeenAt: z.string().nullable(),
  lastSyncAt: z.string().nullable(),
  pendingOutbox: z.number().int().nonnegative(),
  message: z.string().nullable(),
  enrollmentCommandId: z.string().nullable().optional(),
  enrollmentDeviceUserId: z.string().nullable().optional(),
  enrollmentStatus: z.enum(['starting', 'awaiting_scan', 'scanning', 'enrolled', 'failed', 'timed_out', 'completed', 'cancelled']).nullable().optional(),
  enrollmentMessage: z.string().nullable().optional(),
  enrollmentUpdatedAt: z.string().nullable().optional(),
  users: z.number().int().nullable().optional(),
  fingerprints: z.number().int().nullable().optional(),
  records: z.number().int().nullable().optional()
})
const serviceResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional()
})

function bridgePath(): string {
  const dev = join(app.getAppPath(), 'zkteco-bridge', 'bin', 'ZkTecoBridge.exe')
  const packaged = join(process.resourcesPath, 'app.asar.unpacked', 'resources', 'zkteco', 'ZkTecoBridge.exe')
  return app.isPackaged ? packaged : dev
}

function scriptPath(name: string): string {
  const dev = join(app.getAppPath(), 'zkteco-bridge', name)
  const packaged = join(process.resourcesPath, 'app.asar.unpacked', 'resources', 'zkteco', name)
  return app.isPackaged ? packaged : dev
}

function readSupabaseConfig(): { url: string; key: string } | null {
  try {
    const raw = JSON.parse(readFileSync(join(app.getPath('userData'), 'config.json'), 'utf-8')) as { supabaseUrl?: string; supabaseAnonKey?: string }
    if (!raw.supabaseUrl || !raw.supabaseAnonKey) return null
    return { url: raw.supabaseUrl.replace(/\/$/, ''), key: raw.supabaseAnonKey }
  } catch {
    return null
  }
}

/**
 * The renderer can boot its Supabase client from build-time env vars instead of
 * config.json; without this fallback every zkteco authorization check would
 * fail FORBIDDEN even with a valid session in that mode.
 */
function readSupabaseEnvConfig(): { url: string; key: string } | null {
  // VITE_* must use literal dot access so electron-vite can inline them at build
  // time; MAIN_VITE_* stays runtime-readable (bracket access) as added by the user.
  const url = process.env['MAIN_VITE_SUPABASE_URL'] || process.env.VITE_SUPABASE_URL
  const key = process.env['MAIN_VITE_SUPABASE_ANON_KEY'] || process.env.VITE_SUPABASE_ANON_KEY
  if (!url || !key) return null
  return { url: url.replace(/\/$/, ''), key }
}

async function hasDeviceManagePermission(accessToken: string): Promise<boolean> {
  const config = readSupabaseConfig() ?? readSupabaseEnvConfig()
  if (!config || !accessToken) return false
  try {
    const response = await fetch(`${config.url}/rest/v1/rpc/has_perm`, {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ p: 'device.manage' })
    })
    if (!response.ok) return false
    const body: unknown = await response.json()
    return body === true
  } catch {
    // An unreachable backend must fail closed (FORBIDDEN), not hang the IPC
    // call forever or reject with an unhandled network error.
    return false
  }
}

export function parseZkTecoStatus(raw: unknown): ZkTecoStatus | null {
  const parsed = statusSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export class ZkTecoBridgeManager {
  private child: ReturnType<typeof spawn> | null = null
  private socket: Socket | null = null
  private buffer = ''
  private pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  private sequence = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private stopping = false
  private suppressExit = false
  private status: ZkTecoStatus = { ...idleStatus }

  constructor(private readonly sendStatus: (status: ZkTecoStatus) => void) {}

  getStatus(): ZkTecoStatus {
    return { ...this.status }
  }

  private setStatus(next: Partial<ZkTecoStatus>): void {
    this.status = { ...this.status, ...next }
    this.sendStatus(this.getStatus())
  }

  private probePipe(): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = createConnection(PIPE_NAME)
      let finished = false
      const finish = (ok: boolean): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        socket.destroy()
        resolve(ok)
      }
      const timer = setTimeout(() => finish(false), 1500)
      socket.on('connect', () => finish(true))
      socket.on('error', () => finish(false))
    })
  }

  async start(): Promise<void> {
    diag('start called')
    if (this.child || this.stopping) return
    const service = serviceState()
    if (service === 'running' || service === 'pending') {
      // A RUNNING service does not guarantee a live worker: if its pipe is
      // missing the service is a zombie and nobody is serving the device.
      // Probe first so we can recover instead of waiting forever.
      const pipeUp = service === 'running' ? await this.probePipe() : false
      if (pipeUp) {
        diag('service owns device; attaching to its pipe')
        this.setStatus({ state: 'starting', message: null })
        this.connectPipe()
        return
      }
      diag(`service ${service} without a pipe; waiting for it`)
      this.setStatus({ state: 'starting', message: null })
      this.connectPipe()
      return
    }
    this.spawnChild()
  }

  private spawnChild(): void {
    if (this.child || this.stopping) return
    const executable = bridgePath()
    if (!existsSync(executable)) {
      this.setStatus({ state: 'driver-missing', message: 'ZKTeco bridge is not installed' })
      return
    }
    this.setStatus({ state: 'starting', message: null })
    diag('spawning child bridge')
    const child = spawn(executable, ['--pipe'], { windowsHide: true, stdio: 'ignore' })
    this.child = child
    child.on('error', () => {
      // Node may emit `error` without a following `exit`; without clearing the
      // reference start()/spawnChild() keep early-returning and never retry.
      if (this.child === child) this.child = null
      this.disconnectSocket()
      if (this.stopping) return
      this.setStatus({ state: 'error', message: 'Could not start ZKTeco bridge' })
      this.scheduleReconnect()
    })
    child.on('exit', (code) => {
      diag(`child exited code=${code}`)
      if (this.child === child) this.child = null
      this.disconnectSocket()
      if (this.suppressExit) {
        this.suppressExit = false
        return
      }
      if (this.stopping) return
      if (code === 2) {
        // The Windows service already owns the device. Attach to its pipe
        // instead of retrying to spawn another bridge forever.
        this.setStatus({ state: 'reconnecting', message: 'Waiting for ZKTeco bridge' })
        setTimeout(() => { if (!this.stopping) this.connectPipe() }, 400)
      } else this.scheduleReconnect()
    })
    void this.connectPipe()
  }

  /** Releases the app-owned bridge and returns whether one was running. */
  private releaseDevice(): boolean {
    if (!this.child) return false
    diag('handing device to the service')
    const child = this.child
    this.child = null
    this.suppressExit = true
    this.disconnectSocket()
    try {
      child.kill()
    } catch {
      this.suppressExit = false
    }
    return true
  }

  /** Stops the app-owned bridge so a freshly started service can take the device. */
  private handOffToService(): void {
    const released = this.releaseDevice()
    this.setStatus({ state: 'starting', message: null })
    // The service retries a BUSY worker every 5 seconds. Give it one full
    // retry cycle before we try to attach to its pipe.
    setTimeout(() => { if (!this.stopping) this.connectPipe() }, released ? 6000 : 0)
  }

  stop(): void {
    this.stopping = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.disconnectSocket()
    this.child?.kill()
    this.child = null
    this.setStatus({ state: 'idle', message: null })
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopping) return
    this.setStatus({ state: 'reconnecting', message: 'Waiting for ZKTeco bridge' })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.stopping) return
      const service = serviceState()
      if (service === 'running' || service === 'pending') {
        // The service owns the device. Never start a competing bridge here:
        // it would take the device mutex and the service worker would exit
        // BUSY every 5 seconds for as long as the app stays open. If we still
        // hold an app-owned bridge (the service was installed or restarted),
        // release the device and attach to the service pipe instead.
        if (this.child) {
          diag('service is running; releasing device to it')
          this.handOffToService()
          return
        }
        void this.connectPipe()
        return
      }
      this.start()
    }, 3000)
  }

  private disconnectSocket(): void {
    this.socket?.destroy()
    this.socket = null
    this.buffer = ''
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('ZKTeco bridge disconnected'))
    }
    this.pending.clear()
  }

  private connectPipe(): void {
    diag(`connectPipe existing=${!!this.socket}`)
    if (this.socket && !this.socket.destroyed) return
    const socket = createConnection(PIPE_NAME)
    this.socket = socket
    socket.setEncoding('utf-8')
    socket.on('connect', () => {
      this.setStatus({ state: 'connected', message: null })
      void this.request('get_status').catch(() => undefined)
    })
    socket.on('data', (chunk: string) => this.handleData(chunk))
    socket.on('error', () => {
      if (!this.stopping) this.setStatus({ state: 'device-missing', message: 'ZKTeco device is unavailable' })
    })
    socket.on('close', () => {
      if (this.socket === socket) this.socket = null
      if (!this.stopping) this.scheduleReconnect()
    })
  }

  private handleData(chunk: string): void {
    this.buffer += chunk
    // A compromised/buggy bridge must not be able to grow the main process
    // heap without bound by streaming data without a newline.
    if (this.buffer.length > 1_000_000) {
      this.buffer = ''
      this.socket?.destroy()
      diag('pipe frame limit exceeded; connection dropped')
      return
    }
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line) this.handleLine(line)
      newline = this.buffer.indexOf('\n')
    }
  }

  private handleLine(line: string): void {
    try {
      const message = JSON.parse(line) as { id?: string; type?: string; status?: unknown; ok?: boolean; error?: string }
      if (message.type === 'status' && message.status) {
        const parsed = parseZkTecoStatus(message.status)
        if (parsed) this.setStatus(parsed)
        return
      }
      if (!message.id) return
      const pending = this.pending.get(message.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pending.delete(message.id)
      if (message.ok === false) pending.reject(new Error(message.error ?? 'ZKTeco bridge request failed'))
      else pending.resolve(message)
    } catch {
      this.setStatus({ state: 'error', message: 'Invalid ZKTeco bridge response' })
    }
  }

  private request(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    const socket = this.socket
    if (!socket || !socket.writable) return Promise.reject(new Error('ZKTeco bridge is not connected'))
    const id = `${Date.now()}-${++this.sequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('ZKTeco bridge request timed out'))
      }, 10_000)
      this.pending.set(id, { resolve, reject, timer })
      socket.write(`${JSON.stringify({ id, type, ...payload })}\n`)
    })
  }

  /**
   * Proof-of-possession for privileged pipe commands. The bridge only issues a
   * challenge after verifying this process's executable path, and binds the
   * challenge to our PID/connection for 20 seconds with single use. The HMAC
   * key is derived from two nonces in memory only — nothing secret is logged or
   * persisted, and a plain local pipe client cannot produce a valid proof.
   */
  private async privilegedProof(): Promise<{ challenge: string; proof: string }> {
    const clientNonce = randomBytes(32).toString('base64')
    const response = await this.request('auth_challenge', {
      processPath: process.execPath,
      clientNonce
    }) as { ok?: boolean; challenge?: string; serverNonce?: string; error?: string }
    if (response.ok === false || !response.challenge || !response.serverNonce) {
      throw new Error(response.error ?? 'ZKTeco bridge authentication failed')
    }
    const key = createHash('sha256')
      .update(Buffer.concat([Buffer.from(clientNonce, 'base64'), Buffer.from(response.serverNonce, 'base64')]))
      .digest()
    const proof = createHmac('sha256', key).update(Buffer.from(response.challenge, 'base64')).digest('base64')
    key.fill(0)
    return { challenge: response.challenge, proof }
  }

  async health(): Promise<ZkTecoStatus> {
    try {
      const response = await this.request('get_health') as { status?: unknown }
      if (response.status) {
        const parsed = parseZkTecoStatus(response.status)
        if (parsed) this.setStatus(parsed)
      }
    } catch (error) {
      this.setStatus({ state: 'error', message: error instanceof Error ? error.message : 'ZKTeco health check failed' })
    }
    return this.getStatus()
  }

  async authorize(accessToken: string): Promise<boolean> {
    return hasDeviceManagePermission(accessToken)
  }

  async configure(supabaseUrl: string, deviceToken: string, timezone: string): Promise<ZkTecoServiceResult> {
    try {
      const proof = await this.privilegedProof()
      await this.request('configure', {
        supabaseUrl,
        deviceToken,
        timezone,
        // Pin the bridge auth to this exact executable instead of relying on
        // the "any electron.exe in the tree" fallback.
        expectedClientPath: process.execPath,
        challenge: proof.challenge,
        proof: proof.proof
      })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'ZKTeco configuration failed' }
    }
  }

  async enroll(args: ZkTecoEnrollArgs): Promise<ZkTecoEnrollResult> {
    if (!await hasDeviceManagePermission(args.accessToken)) return { ok: false, error: 'FORBIDDEN' }
    try {
      const proof = await this.privilegedProof()
      const response = await this.request(args.watchOnly ? 'watch_enrollment' : 'enroll', {
        deviceUserId: args.deviceUserId,
        name: args.name,
        timeoutSeconds: args.timeoutSeconds ?? 60,
        challenge: proof.challenge,
        proof: proof.proof
      }) as { ok?: boolean; commandId?: string; error?: string }
      if (response.ok === false) return { ok: false, error: response.error ?? 'ENROLL_FAILED' }
      return { ok: true, commandId: response.commandId ?? '' }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'ENROLL_FAILED' }
    }
  }

  /**
   * Single completion probe for a running watch enrollment. The bridge stays
   * silent while the employee registers the finger from the device menu; the
   * app triggers this check once the employee steps back from the terminal.
   */
  async checkEnrollment(commandId: string): Promise<ZkTecoEnrollCheckResult> {
    try {
      const proof = await this.privilegedProof()
      const response = await this.request('check_enrollment', { commandId, challenge: proof.challenge, proof: proof.proof }) as { ok?: boolean; status?: string; count?: number; baseline?: number; error?: string }
      if (response.ok === false) return { ok: false, error: response.error ?? 'CHECK_FAILED' }
      return { ok: true, status: response.status, count: response.count, baseline: response.baseline }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'CHECK_FAILED' }
    }
  }

  async service(action: 'install' | 'start' | 'stop' | 'remove' | 'agent-install' | 'agent-remove', accessToken: string): Promise<ZkTecoServiceResult> {
    try {
      if (!await hasDeviceManagePermission(accessToken)) return { ok: false, error: 'FORBIDDEN' }
      const agent = action.startsWith('agent-')
      const script = scriptPath(agent ? 'install-logon-agent.ps1' : 'install-service.ps1')
      if (!existsSync(script)) return { ok: false, error: 'SERVICE_SCRIPT_MISSING' }
      const scriptAction = agent ? (action === 'agent-install' ? 'install' : 'remove') : action
      const verb = agent ? '' : ' -Verb RunAs'
      // Hand the device over before the service starts. If this app still owns
      // a fallback bridge, the service worker would exit BUSY and the retry
      // cycle could race a newly spawned child for the device.
      if (!agent && (action === 'install' || action === 'start')) this.releaseDevice()
      // The installed path contains spaces. Pass the inner script as an encoded
      // command so PowerShell never splits it into separate arguments.
      const inner = `& '${script.replace(/'/g, "''")}' -Action '${scriptAction}'; exit $LASTEXITCODE`
      const innerEncoded = Buffer.from(inner, 'utf16le').toString('base64')
      const command = `$ErrorActionPreference='Stop'; $p=Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${innerEncoded}')${verb} -Wait -PassThru; exit $p.ExitCode`
      const encoded = Buffer.from(command, 'utf16le').toString('base64')
      let stderr = ''
      const exitCode = await new Promise<number>((resolve, reject) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe']
        })
        child.stderr?.setEncoding('utf8')
        child.stderr?.on('data', (chunk: string) => { stderr += chunk })
        child.on('error', reject)
        child.on('close', (code) => resolve(code ?? 1))
      })
      if (exitCode !== 0) return { ok: false, error: `SERVICE_EXIT_${exitCode}` }
      if (action === 'start' || action === 'install') {
        // The service now owns the device. Release the app bridge so the
        // service worker can acquire the device mutex and open its pipe.
        this.handOffToService()
      } else if (action === 'stop' || action === 'remove') {
        this.setStatus({ state: 'starting', message: null })
        this.start()
      }
      return { ok: true }
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Unknown service action failure'
      return { ok: false, error: `SERVICE_ACTION_FAILED: ${detail}` }
    }
  }
}
