import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  OFFLINE_ERROR,
  cacheClear,
  cacheGet,
  cacheSet,
  isNetworkError,
  outboxAdd,
  outboxList,
  outboxRemove,
  sortOutbox,
  withTimeout
} from '../src/renderer/src/lib/offline'
import {
  rawClient,
  replayOutbox,
  resetNetworkState,
  wrapOfflineClient
} from '../src/renderer/src/lib/offlineClient'
import { OFFLINE_ORDER_BASE, saveOfflineOrder } from '../src/renderer/src/lib/offlineOrder'
import type { CartItem, Product, ProductExtra } from '../src/renderer/src/lib/types'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(async () => {
  resetNetworkState()
  for (const op of await outboxList()) await outboxRemove(op.id)
})

describe('offline storage', () => {
  it('round-trips cached values', async () => {
    await cacheClear()
    await cacheSet('unit:key', { data: [{ id: 1 }], error: null })
    expect(await cacheGet('unit:key')).toEqual({ data: [{ id: 1 }], error: null })
    expect(await cacheGet('unit:missing')).toBeNull()
  })

  it('stores and removes outbox entries', async () => {
    const op = await outboxAdd({
      kind: 'rpc',
      name: 'pay_order',
      args: { p_order: 'o1' },
      createdAt: '2026-01-01T00:00:00.000Z',
      userId: 'u1'
    })
    expect((await outboxList()).map((row) => row.id)).toContain(op.id)
    await outboxRemove(op.id)
    expect((await outboxList()).map((row) => row.id)).not.toContain(op.id)
  })

  it('replays in FIFO order regardless of insertion order', () => {
    const base = { kind: 'rpc' as const, userId: null, attempts: 0, status: 'pending' as const }
    const sorted = sortOutbox([
      { ...base, id: 'b', name: 'second', createdAt: '2026-01-01T00:00:02.000Z' },
      { ...base, id: 'a', name: 'first', createdAt: '2026-01-01T00:00:01.000Z' },
      { ...base, id: 'c', name: 'third', createdAt: '2026-01-01T00:00:03.000Z' }
    ])
    expect(sorted.map((op) => op.name)).toEqual(['first', 'second', 'third'])
  })

  it('classifies transport failures but not business errors', () => {
    expect(isNetworkError({ message: 'TypeError: Failed to fetch' })).toBe(true)
    expect(isNetworkError({ message: 'fetch failed' })).toBe(true)
    expect(isNetworkError(new Error('REQUEST_TIMEOUT'))).toBe(true)
    expect(isNetworkError(OFFLINE_ERROR)).toBe(true)
    expect(isNetworkError({ message: 'duplicate key value', code: '23505' })).toBe(false)
    expect(isNetworkError({ message: 'EMPTY_ORDER' })).toBe(false)
  })

  it('times out hung promises', async () => {
    await expect(withTimeout(new Promise(() => undefined), 5)).rejects.toThrow('REQUEST_TIMEOUT')
  })
})

// Minimal Supabase-like builder: records chained methods, executes on await.
function fakeBuilder(execute: () => Promise<unknown>): unknown {
  const make = (): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (ok?: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => execute().then(ok, bad)
          }
          return () => make()
        }
      }
    )
  return make()
}

function fakeClient(respond: (kind: 'from' | 'rpc', name: string) => Promise<unknown>): SupabaseClient {
  return {
    from(table: string) {
      return fakeBuilder(() => respond('from', table))
    },
    rpc(name: string) {
      return fakeBuilder(() => respond('rpc', name))
    }
  } as unknown as SupabaseClient
}

describe('offline client wrapper', () => {
  it('serves the last successful read when the network fails', async () => {
    await cacheClear()
    let fail = false
    const client = wrapOfflineClient(
      fakeClient(async () => {
        if (fail) return { data: null, error: { message: 'Failed to fetch' } }
        return { data: [{ id: 'p1' }], error: null }
      })
    )

    const first = await client.from('products').select('*')
    expect(first.data).toEqual([{ id: 'p1' }])
    await tick()

    fail = true
    const second = await client.from('products').select('*')
    expect(second.data).toEqual([{ id: 'p1' }])
    expect(second.error).toBeNull()
  })

  it('returns an offline error (not a crash) when nothing is cached', async () => {
    await cacheClear()
    const client = wrapOfflineClient(
      fakeClient(async () => ({ data: null, error: { message: 'Failed to fetch' } }))
    )
    const res = await client.from('never_cached').select('*')
    expect(res.error).toMatchObject({ message: 'OFFLINE' })
  })

  it('queues replayable write RPCs and rejects non-replayable ones', async () => {
    const client = wrapOfflineClient(
      fakeClient(async () => ({ data: null, error: { message: 'fetch failed' } }))
    )
    const queued = await client.rpc('pay_order', { p_order: 'o1' })
    expect((queued as { queued?: boolean }).queued).toBe(true)
    const ops = await outboxList()
    expect(ops.map((op) => op.name)).toContain('pay_order')

    const rejected = await client.rpc('owner_delete', { p_table: 'orders', p_id: 'o1' })
    expect((rejected as { error?: { message?: string } }).error?.message).toBe('OFFLINE')
  })

  it('replays the outbox in order and clears successful entries', async () => {
    await outboxAdd({
      kind: 'rpc',
      name: 'set_order_status',
      args: { n: 1 },
      createdAt: '2026-01-01T00:00:01.000Z',
      userId: null
    })
    await outboxAdd({
      kind: 'rpc',
      name: 'set_order_status',
      args: { n: 2 },
      createdAt: '2026-01-01T00:00:02.000Z',
      userId: null
    })
    const seen: string[] = []
    const raw = {
      rpc: async (name: string, args: Record<string, unknown>) => {
        seen.push(`${name}:${String(args.n)}`)
        return { data: null, error: null }
      }
    } as unknown as SupabaseClient
    const summary = await replayOutbox(raw, null)
    expect(seen).toEqual(['set_order_status:1', 'set_order_status:2'])
    expect(summary.synced).toBe(2)
    expect(await outboxList()).toHaveLength(0)
  })

  it('keeps queued writes when the replay hits a network failure', async () => {
    await outboxAdd({
      kind: 'rpc',
      name: 'set_order_status',
      args: { n: 9 },
      createdAt: '2026-01-01T00:00:01.000Z',
      userId: null
    })
    const raw = {
      rpc: async () => ({ data: null, error: { message: 'Failed to fetch' } })
    } as unknown as SupabaseClient
    const summary = await replayOutbox(raw, null)
    expect(summary.synced).toBe(0)
    expect(summary.remaining).toBe(1)
  })

  it('exposes the raw client for replay', () => {
    const raw = fakeClient(async () => ({ data: null, error: null }))
    expect(rawClient(wrapOfflineClient(raw))).toBe(raw)
  })
})

describe('offline order', () => {
  it('builds a printable pending order and queues the original payload', async () => {
    const product = {
      id: 'prod-1',
      name_ar: 'سوشي رول',
      cost: 5
    } as unknown as Product
    const extra = { id: 'ex-1', name_ar: 'صوص إضافي', price: 2 } as unknown as ProductExtra
    const cart: CartItem[] = [
      {
        key: 'k1',
        product,
        variant: null,
        extras: [{ extra, quantity: 1 }],
        quantity: 2,
        notes: '',
        unitPrice: 22,
        lineTotal: 44
      }
    ]

    const saved = await saveOfflineOrder({
      payload: { order_type: 'takeaway', items: [{ product_id: 'prod-1', quantity: 2 }] },
      options: { payment_method: 'cash', paid_amount: 44, send_to_kitchen: true },
      cart,
      totals: { subtotal: 44, discount: 0, tax: 0, total: 44 },
      discountType: 'none',
      discountValue: 0,
      taxRate: 0,
      orderType: 'takeaway',
      table: null,
      customerName: 'أحمد',
      customerPhone: '0100',
      customerAddress: '',
      notes: '',
      payMethod: 'cash',
      paidValue: 50,
      send: true,
      shiftId: null,
      profile: null,
      createdAt: '2026-12-19T20:00:00.000Z'
    })

    expect(saved.order.local_pending).toBe(true)
    expect(saved.order.order_number).toBe(OFFLINE_ORDER_BASE + saved.localNumber)
    expect(saved.order.total).toBe(44)
    expect(saved.order.payment_status).toBe('paid')
    // Overpayment is clamped exactly like submit_order does.
    expect(saved.payments[0].amount).toBe(44)
    expect(saved.items[0].order_item_extras?.[0].name_snapshot).toBe('صوص إضافي')

    const ops = await outboxList()
    const op = ops.find((row) => row.kind === 'order')
    expect(op).toBeTruthy()
    const payload = (op?.args as { payload: Record<string, unknown> }).payload
    expect(payload.client_ref).toBe(saved.order.id)
    expect(payload.client_created_at).toBe('2026-12-19T20:00:00.000Z')
  })
})
