/**
 * Offline-first plumbing shared by the Supabase wrapper and the auth layer:
 *
 * - a durable read cache so every screen keeps showing the last known data
 *   when the network drops,
 * - a durable outbox for writes that happened while offline (replayed in FIFO
 *   order once the connection is back),
 * - a snapshot of the signed-in profile so the app can boot into the POS
 *   without reaching Supabase,
 * - small helpers for online state, network-error detection and timeouts.
 *
 * Storage is IndexedDB in the app; tests (and the web fallback) get an
 * in-memory implementation with the same API.
 */
import type { AppSettings, Profile } from './types'

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

const DB_NAME = 'sushi-offline'
const DB_VERSION = 1
const KV_STORE = 'kv'
const OUTBOX_STORE = 'outbox'

let dbPromise: Promise<IDBDatabase | null> | null = null

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null)
      return
    }
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(KV_STORE)) db.createObjectStore(KV_STORE)
        if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
          db.createObjectStore(OUTBOX_STORE, { keyPath: 'id' })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

const memoryKv = new Map<string, unknown>()
const memoryOutbox = new Map<string, OutboxOp>()

function requestToPromise<T>(request: IDBRequest<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => resolve(undefined)
  })
}

async function kvGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb()
  if (!db) return memoryKv.get(key) as T | undefined
  try {
    const tx = db.transaction(KV_STORE, 'readonly')
    return (await requestToPromise(tx.objectStore(KV_STORE).get(key))) as T | undefined
  } catch {
    return undefined
  }
}

async function kvSet(key: string, value: unknown): Promise<void> {
  const db = await openDb()
  if (!db) {
    memoryKv.set(key, value)
    return
  }
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(KV_STORE, 'readwrite')
      tx.objectStore(KV_STORE).put(value, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

async function kvDelete(key: string): Promise<void> {
  const db = await openDb()
  if (!db) {
    memoryKv.delete(key)
    return
  }
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(KV_STORE, 'readwrite')
      tx.objectStore(KV_STORE).delete(key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    } catch {
      resolve()
    }
  })
}

// ---------------------------------------------------------------------------
// Read cache
// ---------------------------------------------------------------------------

interface CacheEntry<T = unknown> {
  value: T
  savedAt: number
}

const CACHE_INDEX_KEY = 'cache:index'
const CACHE_MAX_ENTRIES = 400
/** Entries above this size are not worth the disk; they refetch next time. */
const CACHE_MAX_ENTRY_BYTES = 4_000_000

interface CacheIndexRow {
  key: string
  savedAt: number
}

async function readCacheIndex(): Promise<CacheIndexRow[]> {
  return (await kvGet<CacheIndexRow[]>(CACHE_INDEX_KEY)) ?? []
}

export async function cacheGet<T>(key: string): Promise<T | null> {
  const entry = await kvGet<CacheEntry<T>>(`cache:${key}`)
  return entry ? entry.value : null
}

export async function cacheSet(key: string, value: unknown, now = Date.now()): Promise<void> {
  let serialized = ''
  try {
    serialized = JSON.stringify(value)
  } catch {
    return
  }
  if (serialized.length > CACHE_MAX_ENTRY_BYTES) return
  await kvSet(`cache:${key}`, { value, savedAt: now } satisfies CacheEntry)

  const index = (await readCacheIndex()).filter((row) => row.key !== key)
  index.push({ key, savedAt: now })
  if (index.length > CACHE_MAX_ENTRIES) {
    const overflow = index
      .sort((a, b) => a.savedAt - b.savedAt)
      .slice(0, index.length - CACHE_MAX_ENTRIES)
    for (const row of overflow) await kvDelete(`cache:${row.key}`)
    await kvSet(CACHE_INDEX_KEY, index.slice(overflow.length))
  } else {
    await kvSet(CACHE_INDEX_KEY, index)
  }
}

export async function cacheClear(): Promise<void> {
  const index = await readCacheIndex()
  for (const row of index) await kvDelete(`cache:${row.key}`)
  await kvDelete(CACHE_INDEX_KEY)
}

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------

export interface OutboxOp {
  id: string
  kind: 'rpc' | 'order'
  /** RPC name for kind = rpc. */
  name?: string
  /** RPC arguments, or { payload, options } for kind = order. */
  args?: Record<string, unknown>
  /** Wall-clock time of the action, not of the replay. */
  createdAt: string
  userId: string | null
  attempts: number
  lastError?: string | null
  status: 'pending' | 'failed'
}

/** Fired when a write was saved locally instead of reaching the server. */
export const QUEUED_EVENT = 'sushi:write-queued'

const outboxListeners = new Set<() => void>()

export function onOutboxChange(listener: () => void): () => void {
  outboxListeners.add(listener)
  return () => outboxListeners.delete(listener)
}

function emitOutboxChange(): void {
  for (const listener of outboxListeners) {
    try {
      listener()
    } catch {
      // A broken subscriber must not break the write that triggered it.
    }
  }
}

export function newId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID()
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export async function outboxAdd(
  op: Omit<OutboxOp, 'id' | 'attempts' | 'status'> & { id?: string }
): Promise<OutboxOp> {
  const entry: OutboxOp = {
    ...op,
    id: op.id ?? newId(),
    attempts: 0,
    status: 'pending'
  }
  const db = await openDb()
  if (!db) {
    memoryOutbox.set(entry.id, entry)
  } else {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(OUTBOX_STORE, 'readwrite')
        tx.objectStore(OUTBOX_STORE).put(entry)
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      } catch {
        resolve()
      }
    })
  }
  emitOutboxChange()
  return entry
}

export async function outboxList(): Promise<OutboxOp[]> {
  const db = await openDb()
  if (!db) return [...memoryOutbox.values()]
  try {
    const tx = db.transaction(OUTBOX_STORE, 'readonly')
    const rows = (await requestToPromise(tx.objectStore(OUTBOX_STORE).getAll())) as OutboxOp[] | undefined
    return rows ?? []
  } catch {
    return []
  }
}

export async function outboxUpdate(op: OutboxOp): Promise<void> {
  const db = await openDb()
  if (!db) {
    memoryOutbox.set(op.id, op)
  } else {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(OUTBOX_STORE, 'readwrite')
        tx.objectStore(OUTBOX_STORE).put(op)
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  }
  emitOutboxChange()
}

export async function outboxRemove(id: string): Promise<void> {
  const db = await openDb()
  if (!db) {
    memoryOutbox.delete(id)
  } else {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(OUTBOX_STORE, 'readwrite')
        tx.objectStore(OUTBOX_STORE).delete(id)
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  }
  emitOutboxChange()
}

/** FIFO order: the sale must replay before its later status/payment calls. */
export function sortOutbox(ops: OutboxOp[]): OutboxOp[] {
  return [...ops].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  )
}

/** Local, human-facing sequence for orders created while offline. */
export async function nextLocalOrderNumber(): Promise<number> {
  const key = 'local:order-counter'
  const current = (await kvGet<number>(key)) ?? 0
  const next = current + 1
  await kvSet(key, next)
  return next
}

// ---------------------------------------------------------------------------
// Auth snapshot
// ---------------------------------------------------------------------------

const AUTH_SNAPSHOT_KEY = 'auth:snapshot'

export interface CachedAuth {
  profile: Profile
  perms: string[]
  settings: AppSettings
  savedAt: number
}

export async function cacheAuthSnapshot(snapshot: Omit<CachedAuth, 'savedAt'>): Promise<void> {
  await kvSet(AUTH_SNAPSHOT_KEY, { ...snapshot, savedAt: Date.now() } satisfies CachedAuth)
}

export async function readAuthSnapshot(): Promise<CachedAuth | null> {
  return (await kvGet<CachedAuth>(AUTH_SNAPSHOT_KEY)) ?? null
}

export async function clearAuthSnapshot(): Promise<void> {
  await kvDelete(AUTH_SNAPSHOT_KEY)
}

// ---------------------------------------------------------------------------
// Online state + errors
// ---------------------------------------------------------------------------

export function isOnline(): boolean {
  if (typeof navigator === 'undefined') return true
  return navigator.onLine !== false
}

export function subscribeOnline(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

export interface OfflineError {
  message: string
  code: string
  details: string
  hint: string
}

export const OFFLINE_ERROR: OfflineError = {
  message: 'OFFLINE',
  code: 'OFFLINE',
  details: '',
  hint: ''
}

const NETWORK_ERROR_PATTERNS = [
  /failed to fetch/i,
  /fetch failed/i,
  /networkerror/i,
  /network error/i,
  /err_internet_disconnected/i,
  /err_name_not_resolved/i,
  /err_connection/i,
  /err_network/i,
  /econnrefused|econnreset|etimedout|enotfound|eai_again/i,
  /request_timeout/i,
  /\boffline\b/i
]

/**
 * True for transport failures (no connection, server unreachable, aborted
 * fetch). Business errors from Postgres/PostgREST never match, so callers can
 * safely fall back to the cache only for real connectivity problems.
 */
export function isNetworkError(err: unknown): boolean {
  if (!err) return false
  const name = (err as { name?: string }).name
  if (name === 'AuthRetryableFetchError') return true
  const status = (err as { status?: number }).status
  // Gateway "unavailable" answers mean the server could not be reached; a 500
  // is a real server/DB error and must surface as one.
  if (status === 502 || status === 503 || status === 504) return true
  const message =
    (err as { message?: string }).message ??
    (err as { error?: string }).error ??
    (typeof err === 'string' ? err : '')
  if (message === OFFLINE_ERROR.message) return true
  if (name === 'TypeError' && /fetch|network/i.test(message)) return true
  return NETWORK_ERROR_PATTERNS.some((pattern) => pattern.test(message))
}

/** Rejects with TIMEOUT after `ms`; used to fail over to the cache quickly. */
export function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('REQUEST_TIMEOUT')), ms)
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}
