import { useEffect, useState } from 'react'
import { Fingerprint, Loader2, Power, RefreshCw, Save, ShieldCheck, Usb } from 'lucide-react'
import { useAuth, useDb } from '@/lib/auth'
import { humanError } from '@/lib/errors'
import { api } from '@/lib/ipc'
import { useAsync } from '@/lib/hooks'
import { Badge, Button, Field, PageLoader, SectionCard, Select } from '@/components/ui/primitives'
import { useToast } from '@/components/ui/toast'
import { t } from '@/i18n'
import {
  createOrRotateDevice,
  listDevices,
  revokeDeviceToken,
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

      <div className="mt-4 flex flex-wrap gap-2 border-t border-white/[0.06] pt-4">
        <Button
          icon={<Fingerprint className="h-4 w-4" />}
          disabled={busy !== null || !config?.supabaseUrl}
          onClick={() => void run('token', async () => {
            if (!config?.supabaseUrl) throw new Error('SUPABASE_NOT_CONFIGURED')
            await createOrRotateDevice(db, config.supabaseUrl, device)
            await devices.reload()
          })}
        >
          {device?.device_token_hash ? t('zk.rotateToken') : t('zk.bindToken')}
        </Button>
        <Button
          variant="danger"
          icon={<ShieldCheck className="h-4 w-4" />}
          disabled={!device?.device_token_hash || busy !== null}
          onClick={() => void run('revoke', async () => {
            if (!device) return
            await revokeDeviceToken(db, device.id)
            await devices.reload()
          })}
        >
          {t('zk.revokeToken')}
        </Button>
        <Button variant="ghost" icon={<Power className="h-4 w-4" />} disabled={busy !== null} onClick={() => void run('service-install', () => service('install'))}>
          {t('zk.serviceInstall')}
        </Button>
        <Button variant="ghost" disabled={busy !== null} onClick={() => void run('agent-install', () => service('agent-install'))}>{t('zk.agentInstall')}</Button>
        <Button variant="ghost" disabled={busy !== null} onClick={() => void run('agent-remove', () => service('agent-remove'))}>{t('zk.agentRemove')}</Button>
        <Button variant="ghost" disabled={busy !== null} onClick={() => void run('service-start', () => service('start'))}>{t('zk.serviceStart')}</Button>
        <Button variant="ghost" disabled={busy !== null} onClick={() => void run('service-stop', () => service('stop'))}>{t('zk.serviceStop')}</Button>
        <Button variant="ghost" disabled={busy !== null} onClick={() => void run('service-remove', () => service('remove'))}>{t('zk.serviceRemove')}</Button>
      </div>
      {devices.loading && !devices.data && <PageLoader />}
    </SectionCard>
  )
}
