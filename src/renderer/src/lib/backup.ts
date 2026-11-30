import type { SupabaseClient } from '@supabase/supabase-js'
import { api } from './ipc'
import { humanError } from './errors'
import { PERMISSIONS } from './constants'
import { t } from '@/i18n'

// Every table the admin_restore_backup RPC accepts. Keep in sync with
// v_allowed_columns / v_order in the migration; auth.users and the ZKTeco
// device tables are deliberately NOT backed up (see the migration header).
const BACKUP_TABLES = [
  'categories',
  'products',
  'product_variants',
  'product_extras',
  'suppliers',
  'ingredients',
  'recipes',
  'recipe_items',
  'customers',
  'restaurant_tables',
  'expense_categories',
  'employees',
  'profiles',
  'user_permissions',
  'login_history',
  'audit_logs',
  'stock_movements',
  'cash_shifts',
  'cash_transactions',
  'expenses',
  'purchase_orders',
  'purchase_order_items',
  'attendance',
  'orders',
  'order_items',
  'order_item_extras',
  'payments',
  'refunds'
] as const

// Backups written by the previous release contain only these 12 reference
// tables. The RPC treats absent tables as empty, so they remain restorable.
const LEGACY_TABLES = new Set<string>(BACKUP_TABLES.slice(0, 12))

interface BackupFile {
  app: 'sushi-rolls'
  version: 1
  exported_at: string
  tables: Record<string, Record<string, unknown>[]>
  settings: { key: string; value: unknown }[]
}

// PostgREST caps a single response at max_rows (1000 here). A bare select('*')
// therefore produces a *successful* backup that is silently truncated, which is
// worse than an error. Page explicitly, with a deterministic order so no row is
// duplicated or skipped between pages.
const PAGE_SIZE = 500
const MAX_PAGES = 200

async function fetchAll(
  db: SupabaseClient,
  table: string,
  columns = '*'
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []
  // user_permissions has a composite (user_id, permission) key, settings uses
  // "key"; every other table uses "id". A deterministic full ordering prevents
  // rows from being duplicated or skipped between pages.
  const orderColumns = table === 'settings' ? ['key']
    : table === 'user_permissions' ? ['user_id', 'permission']
      : ['id']
  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_SIZE
    let query = db.from(table).select(columns)
    for (const column of orderColumns) query = query.order(column, { ascending: true })
    const { data, error } = await query.range(from, from + PAGE_SIZE - 1)
    if (error) throw error
    const batch = (data ?? []) as unknown as Record<string, unknown>[]
    rows.push(...batch)
    if (batch.length < PAGE_SIZE) return rows
  }
  throw new Error(`BACKUP_TOO_LARGE:${table}`)
}

export async function exportBackup(db: SupabaseClient, userId: string | null): Promise<boolean> {
  const tables: Record<string, Record<string, unknown>[]> = {}
  for (const table of BACKUP_TABLES) {
    tables[table] = await fetchAll(db, table)
  }
  const settings = await fetchAll(db, 'settings', 'key, value')
  const payload: BackupFile = {
    app: 'sushi-rolls',
    version: 1,
    exported_at: new Date().toISOString(),
    tables,
    settings: settings as { key: string; value: unknown }[]
  }
  const json = JSON.stringify(payload)
  const b64 = btoa(unescape(encodeURIComponent(json)))
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const res = await api.file.save({
    dataBase64: b64,
    fileName: `sushi-rolls-backup-${stamp}.json`,
    filters: [{ name: 'JSON', extensions: ['json'] }]
  })
  if (res.ok && userId) {
    const { error: logError } = await db.from('backups').insert({
      name: `backup-${stamp}.json`,
      size_bytes: new TextEncoder().encode(json).length,
      created_by: userId,
      note: 'نسخة يدوية من التطبيق'
    })
    if (logError) throw logError
  }
  return res.ok
}

const TABLE_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const INT_ID = /^\d+$/
const TOP_LEVEL_KEYS = new Set(['app', 'version', 'exported_at', 'tables', 'settings'])
// bigserial primary keys come back as JSON numbers, not UUID strings.
const BIGINT_ID_TABLES = new Set<string>(['login_history', 'stock_movements', 'cash_transactions', 'audit_logs'])
const NO_ID_TABLES = new Set<string>(['user_permissions'])
const PERMISSION_KEYS = new Set(PERMISSIONS.map((p) => p.key))

export interface RestoreSummary {
  ok?: boolean
  tables?: Record<string, number>
  rows_upserted?: number
  dangling_refs_nulled?: number
  rows_skipped?: number
  sequence_numbers_reassigned?: number
  daily_numbers_reassigned?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validRowId(value: unknown, table: string): boolean {
  if (BIGINT_ID_TABLES.has(table)) {
    return (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      || (typeof value === 'string' && INT_ID.test(value))
  }
  return typeof value === 'string' && UUID.test(value)
}

/** Strict client-side mirror of the admin_restore_backup RPC input contract. */
function validateBackup(value: unknown): BackupFile | null {
  if (!isRecord(value) || value.app !== 'sushi-rolls' || value.version !== 1 || !isRecord(value.tables)) return null
  if (Object.keys(value).some((key) => !TOP_LEVEL_KEYS.has(key))) return null
  if (value.exported_at !== undefined && typeof value.exported_at !== 'string') return null

  const tableKeys = Object.keys(value.tables)
  const isFull = tableKeys.length === BACKUP_TABLES.length
  const isLegacy = tableKeys.length === LEGACY_TABLES.size && tableKeys.every((k) => LEGACY_TABLES.has(k))
  if (!isFull && !isLegacy) return null
  for (const table of tableKeys) {
    if (!BACKUP_TABLES.includes(table as (typeof BACKUP_TABLES)[number])) return null
    const rows = value.tables[table]
    if (!Array.isArray(rows)) return null
    for (const row of rows) {
      // Mirror the RPC: perms have a composite key, bigserial tables a numeric
      // id, every other table a UUID id. Reject prototype-polluting keys too.
      if (NO_ID_TABLES.has(table)) {
        if (!isRecord(row) || typeof row.user_id !== 'string' || !UUID.test(row.user_id)
          || typeof row.permission !== 'string' || !PERMISSION_KEYS.has(row.permission)) return null
      } else if (!isRecord(row) || !validRowId(row.id, table)) {
        return null
      }
      for (const key of Object.keys(row)) {
        if (!TABLE_KEY.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') return null
      }
    }
  }

  if (!Array.isArray(value.settings)) return null
  for (const setting of value.settings) {
    if (!isRecord(setting) || typeof setting.key !== 'string' || !TABLE_KEY.test(setting.key) || !('value' in setting)) return null
  }
  return value as unknown as BackupFile
}

export async function importBackup(
  db: SupabaseClient
): Promise<{ ok: boolean; canceled?: boolean; error?: string; summary?: RestoreSummary }> {
  const picked = await api.file.open({ filters: [{ name: 'JSON', extensions: ['json'] }] })
  if (!picked.ok || !picked.dataBase64) return { ok: false, canceled: picked.canceled, error: picked.error }
  try {
    let parsed: unknown
    try {
      parsed = JSON.parse(decodeURIComponent(escape(atob(picked.dataBase64))))
    } catch {
      return { ok: false, error: t('settings.restoreBad') }
    }
    const payload = validateBackup(parsed)
    if (!payload) return { ok: false, error: t('settings.restoreBad') }

    // One atomic, permission-checked RPC. The database owns table ordering,
    // conflict targets and the transaction; the client never writes 29 tables
    // separately and can no longer leave a half-restored database behind.
    // Contract: public.admin_restore_backup(p_payload jsonb) returns jsonb.
    const { data, error } = await db.rpc('admin_restore_backup', { p_payload: payload })
    if (error) return { ok: false, error: humanError(error) }
    if (isRecord(data)) {
      if (data.ok === false || (typeof data.error === 'string' && data.error)) {
        return { ok: false, error: humanError(String(data.error ?? '')) }
      }
      return { ok: true, summary: data as unknown as RestoreSummary }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: humanError(err) }
  }
}
