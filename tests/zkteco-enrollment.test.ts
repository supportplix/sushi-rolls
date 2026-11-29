import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const health = vi.hoisted(() => vi.fn())
const enroll = vi.hoisted(() => vi.fn())
const checkEnrollment = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ipc', () => ({
  api: { zkteco: { health, enroll, checkEnrollment } }
}))

import { checkLiveEnrollment, enrollFingerprintLive } from '@/lib/zkteco'

describe('enrollFingerprintLive', () => {
  beforeEach(() => {
    health.mockReset()
    enroll.mockReset()
    checkEnrollment.mockReset()
  })

  function createLiveDb(deviceUserId: string | null) {
    const calls: string[] = []
    const rpc = vi.fn(async (name: string, _args: Record<string, unknown>) => {
      calls.push(name)
      if (name === 'zkteco_reserve_device_user') {
        return { data: deviceUserId ? { device_user_id: deviceUserId, ok: true } : null, error: null }
      }
      return { data: null, error: null }
    })
    return {
      client: {
        from: vi.fn(() => { throw new Error('live enrollment must not poll command rows') }),
        rpc,
        auth: { getSession: async () => ({ data: { session: { access_token: 'admin-token' } } }) }
      } as unknown as SupabaseClient,
      calls,
      rpc
    }
  }

  it('reserves the device user id instead of enqueuing a create_user command', async () => {
    enroll.mockResolvedValue({ ok: true, commandId: 'watch-1' })
    const db = createLiveDb('1001')

    await expect(enrollFingerprintLive(db.client, 'employee-1', 'Ahmed')).resolves.toBe('watch-1')

    expect(db.calls).toEqual(['zkteco_reserve_device_user', 'zkteco_update_enrollment'])
    expect(db.rpc).toHaveBeenCalledWith('zkteco_reserve_device_user', { p_employee_id: 'employee-1' })
    expect(enroll).toHaveBeenCalledWith(expect.objectContaining({
      deviceUserId: '1001',
      name: 'Ahmed',
      watchOnly: true,
      accessToken: 'admin-token'
    }))
  })

  it('fails when no device user id could be reserved', async () => {
    const db = createLiveDb(null)

    await expect(enrollFingerprintLive(db.client, 'employee-1', 'Ahmed')).rejects.toThrow('DEVICE_MAPPING_MISSING')
    expect(enroll).not.toHaveBeenCalled()
  })

  it('does not start the watch when the terminal reports a failure', async () => {
    enroll.mockResolvedValue({ ok: false, error: 'DEVICE_BUSY' })
    const db = createLiveDb('1001')

    await expect(enrollFingerprintLive(db.client, 'employee-1', 'Ahmed')).rejects.toThrow('DEVICE_BUSY')
  })

  it('surfaces a missing schema as a deployable error', async () => {
    const db = createLiveDb('1001')
    db.rpc.mockImplementation(async (name: string): Promise<{ data: any; error: any }> => {
      if (name === 'zkteco_reserve_device_user') {
        return { data: null, error: { code: 'PGRST202', message: 'function missing' } }
      }
      return { data: null, error: null }
    })

    await expect(enrollFingerprintLive(db.client, 'employee-1', 'Ahmed')).rejects.toThrow('ZKTECO_SCHEMA_NOT_DEPLOYED')
  })
})

describe('checkLiveEnrollment', () => {
  beforeEach(() => {
    checkEnrollment.mockReset()
  })

  const authDb = {
    auth: { getSession: async () => ({ data: { session: { access_token: 'admin-token' } } }) }
  } as unknown as SupabaseClient

  it('asks the authorized bridge to probe the running watch enrollment', async () => {
    checkEnrollment.mockResolvedValue({ ok: true, status: 'awaiting_scan', count: 3, baseline: 3 })

    await expect(checkLiveEnrollment(authDb, 'watch-1')).resolves.toEqual({ ok: true, status: 'awaiting_scan', count: 3, baseline: 3 })
    expect(checkEnrollment).toHaveBeenCalledWith({ commandId: 'watch-1', accessToken: 'admin-token' })
  })

  it('reports a completed registration', async () => {
    checkEnrollment.mockResolvedValue({ ok: true, status: 'enrolled', count: 4, baseline: 3 })

    await expect(checkLiveEnrollment(authDb, 'watch-1')).resolves.toMatchObject({ ok: true, status: 'enrolled' })
  })

  it('propagates bridge errors', async () => {
    checkEnrollment.mockResolvedValue({ ok: false, error: 'NO_ACTIVE_ENROLLMENT' })

    await expect(checkLiveEnrollment(authDb, 'watch-1')).resolves.toMatchObject({ ok: false, error: 'NO_ACTIVE_ENROLLMENT' })
  })
})
