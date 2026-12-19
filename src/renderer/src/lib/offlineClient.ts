/**
 * Supabase client wrapper that makes the app survive an internet outage:
 *
 * - reads (`.from(...).select(...)` and read-only RPCs) are cached; when the
 *   network fails the last successful answer is returned instead of an error,
 * - write RPCs that are safe to replay (payments, status changes, shifts, ...)
 *   are queued in the outbox and executed in order once the connection is
 *   back,
 * - `submit_order` is deliberately NOT queued here: the POS builds the local
 *   receipt and the outbox entry itself so it can print and reset the cart.
 *
 * Everything else behaves exactly like the real client.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  OFFLINE_ERROR,
  QUEUED_EVENT,
  cacheGet,
  cacheSet,
  isNetworkError,
  isOnline,
  outboxAdd,
  outboxList,
  outboxRemove,
  outboxUpdate,
  sortOutbox,
  withTimeout
} from './offline'

/** Fast failover to the cache; a POS should never wait a minute on a dead link. */
const READ_TIMEOUT_MS = 8_000
const MAX_REPLAY_ATTEMPTS = 5
/** Once a request fails at the transport level, skip the network for a bit. */
const NETWORK_COOLDOWN_MS = 20_000

let networkDownUntil = 0

function networkLikelyDown(): boolean {
  return !isOnline() || Date.now() < networkDownUntil
}

function markNetworkFailure(): void {
  networkDownUntil = Date.now() + NETWORK_COOLDOWN_MS
}

/** Test hook: forget the cooldown between scenarios. */
export function resetNetworkState(): void {
  networkDownUntil = 0
}

if (typeof window !== 'undefined') {
  // A fresh connection event is the one signal that the cooldown is stale.
  window.addEventListener('online', () => {
    networkDownUntil = 0
  })
}

/**
 * RPCs that only read; their answers are cached like table reads.
 * instance_status is deliberately absent: the boot sequence must see the real
 * network failure (not a cached success) to decide it is running offline.
 */
const READ_ONLY_RPCS = new Set([
  'get_dashboard',
  'report_sales_by_day',
  'report_payment_methods',
  'report_order_types',
  'report_profit',
  'report_products_sold',
  'report_expenses_by_category',
  'report_inventory_value',
  'report_cashier_sales',
  'report_customers'
])

/**
 * Write RPCs that are safe enough to replay later in FIFO order: the order
 * lifecycle only. Everything else stays online-only on purpose:
 * - shift/till operations (open_shift, close_shift, cash_adjust) touch money
 *   that a human is counting right now,
 * - inventory/purchases/attendance would be replayed with the wrong timestamp
 *   or against a stale stock count,
 * - destructive or device-bound calls (owner_delete, admin_restore_backup,
 *   zkteco_*, bootstrap_admin) must fail loudly.
 * The POS sale itself is queued by the POS (see offlineOrder.ts).
 */
const QUEUEABLE_RPCS = new Set([
  'pay_order',
  'set_order_status',
  'cancel_order',
  'refund_order',
  'split_order',
  'transfer_table'
])

interface QueryResult {
  data: unknown
  error: unknown
  count?: number | null
  status?: number
  statusText?: string
  queued?: boolean
}

interface ChainCall {
  method: string
  args: unknown[]
}

interface WrapOptions {
  /** Current signed-in profile, used to tag queued writes. */
  userId?: () => string | null
}

function normalizeError(err: unknown): unknown {
  if (err && typeof err === 'object') return err
  return { message: String(err ?? 'UNKNOWN') }
}

function offlineResult(): QueryResult {
  return { data: null, error: OFFLINE_ERROR, status: 0, statusText: 'OFFLINE' }
}

/** JSON with sorted object keys so the same query always maps to one cache key. */
function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

/** Args must survive an IndexedDB round-trip; drop what cannot. */
function toStorable(value: unknown): unknown {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return null
  }
}

const WRITE_METHODS = new Set(['insert', 'update', 'upsert', 'delete'])

function isReadChain(calls: ChainCall[]): boolean {
  return !calls.some((call) => WRITE_METHODS.has(call.method))
}

// The signed-in user is part of the key: RLS means two users can get different
// rows for the same query, and a cached answer must never leak across logins.
function queryCacheKey(table: string, calls: ChainCall[], userId: string | null): string {
  return `q:${userId ?? 'anon'}:${table}:${stableStringify(calls.map((call) => [call.method, call.args]))}`
}

function rpcCacheKey(name: string, args: unknown, userId: string | null): string {
  return `rpc:${userId ?? 'anon'}:${name}:${stableStringify(args ?? {})}`
}

/**
 * Wraps a Supabase builder so the chain keeps behaving like the original
 * (every method returns the next builder) while `await` is routed through
 * `execute`, which decides between network, cache and outbox.
 */
function chainProxy<T extends object>(
  target: T,
  calls: ChainCall[],
  execute: (tip: unknown) => Promise<QueryResult>
): T {
  let pending: Promise<QueryResult> | null = null

  const run = (tip: unknown): Promise<QueryResult> => {
    if (!pending) pending = execute(tip)
    return pending
  }

  const wrap = (current: unknown): unknown =>
    new Proxy(current as object, {
      get(t, prop) {
        if (prop === 'then') {
          return (
            onFulfilled?: (value: QueryResult) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) => run(t).then(onFulfilled, onRejected)
        }
        if (prop === 'catch') {
          return (onRejected: (reason: unknown) => unknown) => run(t).catch(onRejected)
        }
        if (prop === 'finally') {
          return (onFinally: () => void) => run(t).finally(onFinally)
        }
        const value = Reflect.get(t, prop)
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            const next = (value as (...a: unknown[]) => unknown).apply(t, args)
            if (next && typeof (next as { then?: unknown }).then === 'function') {
              if (prop !== 'abortSignal' && prop !== 'throwOnError') {
                calls.push({ method: String(prop), args: args.map(toStorable) })
              }
              return wrap(next)
            }
            return next
          }
        }
        return value
      }
    })

  return wrap(target) as T
}

export function wrapOfflineClient(client: SupabaseClient, options: WrapOptions = {}): SupabaseClient {
  const currentUserId = (): string | null => options.userId?.() ?? null

  const runTable = async (table: string, calls: ChainCall[], tip: unknown): Promise<QueryResult> => {
    const read = isReadChain(calls)
    const key = queryCacheKey(table, calls, currentUserId())

    if (networkLikelyDown()) {
      if (read) return (await cacheGet<QueryResult>(key)) ?? offlineResult()
      return offlineResult()
    }

    let result: QueryResult
    try {
      const raw = Promise.resolve(tip as PromiseLike<QueryResult>)
      result = read ? await withTimeout(raw, READ_TIMEOUT_MS) : await raw
    } catch (err) {
      if (!isNetworkError(err)) return { data: null, error: normalizeError(err) }
      markNetworkFailure()
      return read ? (await cacheGet<QueryResult>(key)) ?? offlineResult() : offlineResult()
    }

    if (result?.error && isNetworkError(result.error)) {
      markNetworkFailure()
      return read ? (await cacheGet<QueryResult>(key)) ?? offlineResult() : offlineResult()
    }
    if (read && !result?.error) void cacheSet(key, result)
    return result
  }

  const runRpc = async (
    name: string,
    args: Record<string, unknown> | undefined,
    tip: unknown
  ): Promise<QueryResult> => {
    const cacheable = READ_ONLY_RPCS.has(name)
    const queueable = QUEUEABLE_RPCS.has(name)
    const key = rpcCacheKey(name, args, currentUserId())

    const queue = async (): Promise<QueryResult> => {
      await outboxAdd({
        kind: 'rpc',
        name,
        args: args ?? {},
        createdAt: new Date().toISOString(),
        userId: currentUserId()
      })
      // Let the shell tell the user why the screen did not change.
      if (typeof window !== 'undefined') window.dispatchEvent(new Event(QUEUED_EVENT))
      return { data: null, error: null, queued: true, status: 202, statusText: 'Queued' }
    }

    if (networkLikelyDown()) {
      if (cacheable) return (await cacheGet<QueryResult>(key)) ?? offlineResult()
      if (queueable) return queue()
      return offlineResult()
    }

    let result: QueryResult
    try {
      const raw = Promise.resolve(tip as PromiseLike<QueryResult>)
      result = cacheable ? await withTimeout(raw, READ_TIMEOUT_MS) : await raw
    } catch (err) {
      if (!isNetworkError(err)) return { data: null, error: normalizeError(err) }
      markNetworkFailure()
      if (cacheable) return (await cacheGet<QueryResult>(key)) ?? offlineResult()
      return queueable ? queue() : offlineResult()
    }

    if (result?.error && isNetworkError(result.error)) {
      markNetworkFailure()
      if (cacheable) return (await cacheGet<QueryResult>(key)) ?? offlineResult()
      return queueable ? queue() : offlineResult()
    }
    if (cacheable && !result?.error) void cacheSet(key, result)
    return result
  }

  return new Proxy(client, {
    get(target, prop, receiver) {
      // Escape hatch for the outbox replay: re-sending a queued write through
      // the wrapper could queue it a second time if the link drops mid-replay.
      if (prop === '__raw') return target
      if (prop === 'from') {
        return (table: string, fromOptions?: unknown) => {
          const calls: ChainCall[] = []
          const builder = (target.from as (...a: unknown[]) => object)(table, fromOptions)
          return chainProxy(builder, calls, (tip) => runTable(table, calls, tip))
        }
      }
      if (prop === 'rpc') {
        return (name: string, args?: Record<string, unknown>, rpcOptions?: unknown) => {
          const calls: ChainCall[] = []
          const builder = (target.rpc as (...a: unknown[]) => object)(name, args, rpcOptions)
          return chainProxy(builder, calls, (tip) => runRpc(name, args, tip))
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    }
  }) as SupabaseClient
}

export interface ReplaySummary {
  synced: number
  failed: number
  remaining: number
}

/** The unwrapped client, for replay and other paths that must hit the network directly. */
export function rawClient(client: SupabaseClient): SupabaseClient {
  return (client as unknown as { __raw?: SupabaseClient }).__raw ?? client
}

let inFlightReplay: Promise<ReplaySummary> | null = null

/**
 * Executes queued writes oldest-first. Stops on the first transport error
 * (retry when the link is back), keeps going past business errors so one bad
 * entry cannot block the rest of the queue forever.
 *
 * Concurrent callers (an effect re-running while a replay is still in flight)
 * share one execution: replaying the same outbox twice would duplicate sales.
 */
export function replayOutbox(client: SupabaseClient, userId: string | null): Promise<ReplaySummary> {
  if (inFlightReplay) return inFlightReplay
  inFlightReplay = runReplay(client, userId).finally(() => {
    inFlightReplay = null
  })
  return inFlightReplay
}

async function runReplay(client: SupabaseClient, userId: string | null): Promise<ReplaySummary> {
  if (!isOnline()) return { synced: 0, failed: 0, remaining: (await outboxList()).length }

  let synced = 0
  let failed = 0
  let stopped = false
  for (const op of sortOutbox(await outboxList())) {
    if (op.status === 'failed') continue
    // Writes are replayed as the user who made them; another cashier's queue
    // waits until that user signs in again.
    if (op.userId && op.userId !== userId) continue
    if (stopped) continue

    let error: unknown = null
    try {
      const result =
        op.kind === 'order'
          ? await client.rpc('submit_order', {
              p_payload: (op.args?.payload ?? {}) as Record<string, unknown>,
              p_options: (op.args?.options ?? {}) as Record<string, unknown>
            })
          : await client.rpc(op.name ?? '', (op.args ?? {}) as Record<string, unknown>)
      error = result.error
    } catch (err) {
      error = err
    }

    if (error) {
      const code = (error as { code?: string }).code
      const message = (error as { message?: string }).message ?? ''
      // Transport loss or an expired JWT is temporary: keep the entry and try
      // again later instead of burning its attempts.
      if (isNetworkError(error) || code === 'PGRST301' || code === '401' || /jwt expired/i.test(message)) {
        stopped = true
        continue
      }
      const next: typeof op = {
        ...op,
        attempts: op.attempts + 1,
        lastError: (error as { message?: string }).message ?? String(error)
      }
      if (next.attempts >= MAX_REPLAY_ATTEMPTS) next.status = 'failed'
      await outboxUpdate(next)
      failed += 1
      continue
    }
    await outboxRemove(op.id)
    synced += 1
  }

  const remaining = (await outboxList()).filter((op) => op.status === 'pending').length
  return { synced, failed, remaining }
}
