import { useEffect, useState } from 'react'
import { Fingerprint, Loader2, RefreshCw, Save, Usb } from 'lucide-react'
import { useAuth, useDb } from '@/lib/auth'
import { humanError } from '@/lib/errors'
import { api } from '@/lib/ipc'
import { useAsync } from '@/lib/hooks'
import { Badge, Button, Field, PageLoader, SectionCard, Select } from '@/components/ui/primitives'
import { useToast } from '@/components/ui/toast'
import { t } from '@/i18n'
import {
  configureBridge,
  createDeviceToken,
  createOrRotateDevice,
  hashDeviceToken,
  listDevices,
  updateDevice,
  type AttendanceDevice
} from '@/lib/zkteco'
import type { ZkTecoStatus } from '@shared/ipc'

// The bridge only maps these exact IANA ids; anything else falls back to Cairo.
const TIMEZONES = [
  'Africa/Cairo',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Paris',
  'Asia/Riyadh',
  'Asia/Dubai',
  'Asia/Kolkata',
  'UTC'
] as const
const DEFAULT_TIMEZONE: (typeof TIMEZONES)[number] = 'Africa/Cairo'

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
  message: null
}

export default function ZKTecoSettingsCard(): JSX.Element {
  const db = useDb()
  const { can, config, profile } = useAuth()
  const canManageDevice = can('device.manage') || profile?.role === 'super_admin'
  const toast = useToast()
  const [status, setStatus] = useState<ZkTecoStatus>(idleStatus)
  const [busy, setBusy] = useState<string | null>(null)
  const [setupStep, setSetupStep] = useState('')
  const [mode, setMode] = useState('alternating')
  const [background, setBackground] = useState('app_only')
  const [timezone, setTimezone] = useState<string>(DEFAULT_TIMEZONE)

  const devices = useAsync(async () => {
    if (!canManageDevice) return [] as AttendanceDevice[]
    return listDevices(db)
  }, [db, canManageDevice])
  const device = devices.data?.[0] ?? null

  useEffect(() => {
    void api.zkteco.status().then(setStatus)
    return api.zkteco.onStatus(setStatus)
  }, [])

  useEffect(() => {
    if (!device) return
    setMode(device.attendance_mode)
    setBackground(device.background_mode)
    setTimezone(TIMEZONES.includes(device.timezone as (typeof TIMEZONES)[number]) ? device.timezone : DEFAULT_TIMEZONE)
  }, [device])

  const run = async (name: string, action: () => Promise<void>): Promise<void> => {
    setBusy(name)
    try {
      await action()
      toast.success(t('zk.saved'))
    } catch (error) {
      toast.error(humanError(error))
    } finally {
      setBusy(null)
    }
  }

  const service = async (action: 'install' | 'start' | 'stop' | 'remove' | 'agent-install' | 'agent-remove'): Promise<void> => {
    const { data } = await db.auth.getSession()
    const accessToken = data.session?.access_token
    if (!accessToken) throw new Error('NO_SESSION')
    const result = await api.zkteco.service({ action, accessToken })
    if (!result.ok) throw new Error(result.error ?? 'SERVICE_ACTION_FAILED')
  }

  // One button does the whole bootstrap: create the device row if needed,
  // install/start the Windows service, bind a fresh token to BOTH the database
  // and the bridge, then verify the terminal is reachable. Safe to run on a
  // new machine or after an update; no manual button order to remember.
  const autoSetup = async (): Promise<void> => {
    if (!config?.supabaseUrl) {
      toast.error(t('SUPABASE_NOT_CONFIGURED'))
      return
    }
    setBusy('auto')
    try {
      setSetupStep(t('zk.stepPreparing'))
      let current = (await listDevices(db))[0] ?? null
      if (!current) {
        const token = createDeviceToken()
        const tokenHash = await hashDeviceToken(token)
        const { error } = await db.rpc('zkteco_upsert_device', {
          p_device: {
            name: 'ZKTeco LX15',
            usb_vid: '1B55',
            usb_pid: '0A01',
            timezone: DEFAULT_TIMEZONE
          },
          p_token_hash: tokenHash
        })
        if (error) throw error
        current = (await listDevices(db))[0] ?? null
        if (!current) throw new Error('DEVICE_NOT_FOUND')
        await configureBridge(db, config.supabaseUrl, token, current.timezone ?? DEFAULT_TIMEZONE)
      }

      setSetupStep(t('zk.stepService'))
      await service('install')

      setSetupStep(t('zk.stepBinding'))
      let ready = false
      for (let attempt = 0; attempt < 25; attempt += 1) {
        const probe = await api.zkteco.health()
        if (probe.state !== 'idle' && probe.state !== 'error') {
          setStatus(probe)
          ready = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      if (!ready) throw new Error('BRIDGE_NOT_READY')
      await createOrRotateDevice(db, config.supabaseUrl, current)

      setSetupStep(t('zk.stepVerify'))
      const final = await api.zkteco.health()
      setStatus(final)
      if (final.state === 'error') throw new Error(final.message ?? 'DEVICE_NOT_CONNECTED')
      await devices.reload()
      setSetupStep(t('zk.stepDone'))
      toast.success(t('zk.setupDone'))
    } catch (error) {
      setSetupStep(humanError(error))
      toast.error(humanError(error))
    } finally {
      setBusy(null)
    }
  }

  if (!canManageDevice) return <></>

  return (
    <SectionCard title={t('zk.title')}>
      {devices.error && (
        <div className="mb-4 rounded-xl border border-brand-redSoft/30 bg-brand-redSoft/10 p-3 text-[11px] text-brand-redSoft" role="alert">
          {t('zk.loadFailed', { message: humanError(devices.error) })}
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-3 rounded-2xl border border-white/[0.08] bg-black/30 p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-bold">
              <Usb className="h-4 w-4 text-brand-gold" />
              {t('zk.deviceState')}
            </div>
            <Badge color={status.state === 'connected' ? '#3DBE7A' : '#E4BE54'}>
              {status.state === 'connected' ? t('zk.connected') : status.state}
            </Badge>
          </div>
          <div className="grid grid-cols-2 gap-2 text-[11px] text-txt-dim">
            <div>{t('zk.name')} {status.deviceName ?? '—'}</div>
            <div>Serial: {status.serialNumber ?? '—'}</div>
            <div>Firmware: {status.firmware ?? '—'}</div>
            <div>{t('zk.transport')} {status.transport ?? '—'}</div>
            <div>{t('zk.lastSeen')} {status.lastSeenAt ? new Date(status.lastSeenAt).toLocaleString('ar-EG') : '—'}</div>
            <div>{t('zk.lastSync')} {status.lastSyncAt ? new Date(status.lastSyncAt).toLocaleString('ar-EG') : '—'}</div>
            <div>{t('zk.pending')} {status.pendingOutbox}</div>
            <div>{t('zk.drift')} {device?.clock_drift_seconds ?? '—'} {t('zk.seconds')}</div>
            <div>{t('zk.users')} {status.users ?? '—'}</div>
            <div>{t('zk.fingerprints')} {status.fingerprints ?? '—'}</div>
            <div>{t('zk.records')} {status.records ?? '—'}</div>
          </div>
          {status.message && <div className="text-[11px] text-brand-redSoft">{status.message}</div>}
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw className="h-3.5 w-3.5" />}
            onClick={() => void run('health', async () => setStatus(await api.zkteco.health()))}
          >
            {t('zk.recheck')}
          </Button>
        </div>

        <div className="space-y-3">
          <Field label={t('zk.attendancePolicy')}>
            <Select
              value={mode}
              onChange={setMode}
              options={[
                { value: 'alternating', ar: t('zk.mode.alternating') },
                { value: 'device_state', ar: t('zk.mode.deviceState') },
                { value: 'raw_only', ar: t('zk.mode.rawOnly') }
              ]}
            />
          </Field>
          <Field label={t('zk.backgroundMode')}>
            <Select
              value={background}
              onChange={setBackground}
              options={[
                { value: 'app_only', ar: t('zk.background.appOnly') },
                { value: 'logon_agent', ar: t('zk.background.logonAgent') },
                { value: 'windows_service', ar: t('zk.background.windowsService') }
              ]}
            />
          </Field>
          <Field label={t('zk.timezone')}>
            <Select
              value={timezone}
              onChange={setTimezone}
              options={TIMEZONES.map((zone) => ({ value: zone, ar: zone }))}
            />
          </Field>
          <Button
            icon={busy === 'save' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            disabled={!device || busy !== null}
            onClick={() => void run('save', async () => {
              if (!device) return
              if (!TIMEZONES.includes(timezone as (typeof TIMEZONES)[number])) throw new Error('INVALID_TIMEZONE')
              await updateDevice(db, device.id, {
                attendance_mode: mode as AttendanceDevice['attendance_mode'],
                background_mode: background as AttendanceDevice['background_mode'],
                timezone
              })
              await devices.reload()
            })}
          >
            {t('zk.saveSettings')}
          </Button>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-white/[0.06] pt-4">
        <Button
          icon={busy === 'auto' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Fingerprint className="h-4 w-4" />}
          disabled={busy !== null || !config?.supabaseUrl}
          onClick={() => void autoSetup()}
        >
          {t('zk.autoSetup')}
        </Button>
        {setupStep && (
          <span className="min-w-0 flex-1 text-[11px] text-txt-dim" role="status" aria-live="polite">
            {setupStep}
          </span>
        )}
      </div>
      {devices.loading && !devices.data && <PageLoader />}
    </SectionCard>
  )
}
