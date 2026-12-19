export type Lang = 'ar' | 'en'

/** Shared HTML escaping for printed receipts and reports (user-entered DB values). */
export function escapeHtml(v: string | number | null | undefined): string {
  return String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function money(value: number | string | null | undefined, lang: Lang = 'ar'): string {
  const n = Number(value ?? 0)
  const neg = n < 0
  const abs = Math.abs(n)
  const rounded = Math.round(abs * 100) / 100
  let text = Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
  if (rounded >= 1000) {
    text = Number(rounded).toLocaleString('en-US', { maximumFractionDigits: 2 })
  }
  const suffix = lang === 'ar' ? 'ج.م.' : 'EGP'
  return `${neg ? '-' : ''}${text} ${suffix}`
}

export function num(value: number | string | null | undefined, maxFrac = 2): string {
  const n = Number(value ?? 0)
  return n.toLocaleString('en-US', { maximumFractionDigits: maxFrac })
}

const ARABIC_INDIC_DIGITS = '٠١٢٣٤٥٦٧٨٩'
const EXTENDED_ARABIC_DIGITS = '۰۱۲۳۴۵۶۷۸۹'

/** Money inputs may contain Arabic-Indic digits and Arabic decimal separators. */
function normalizeNumeric(value: string): string {
  let out = ''
  for (const char of String(value)) {
    const arabic = ARABIC_INDIC_DIGITS.indexOf(char)
    if (arabic !== -1) {
      out += String(arabic)
      continue
    }
    const extended = EXTENDED_ARABIC_DIGITS.indexOf(char)
    if (extended !== -1) {
      out += String(extended)
      continue
    }
    out += char
  }
  return out
    .replace(/٫/g, '.') // Arabic decimal separator
    .replace(/[٬،,]/g, ',') // Arabic/Persian/Latin thousands separators
    .replace(/−/g, '-') // Unicode minus
}

export function parseNum(value: string): number {
  if (!value) return 0
  const normalized = normalizeNumeric(value).replace(/,/g, '')
  const match = normalized.match(/-?\d*\.?\d+/)
  if (!match) return 0
  const n = Number(match[0])
  return Number.isFinite(n) ? n : 0
}

const locale = (lang: Lang): string => (lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB')

/**
 * The restaurant runs on Cairo wall-clock time: invoice days, attendance and
 * every report server-side are anchored to Africa/Cairo. Formatting and day
 * ranges must use the same zone even when the POS machine is misconfigured or
 * runs in a different timezone, otherwise "today" and printed times disagree
 * with the database.
 */
export const BUSINESS_TIME_ZONE = 'Africa/Cairo'

const DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  timeZone: BUSINESS_TIME_ZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric'
}
const TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  timeZone: BUSINESS_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: true
}

/**
 * `Intl.DateTimeFormat` construction is comparatively expensive and tables can
 * format thousands of cells. Formatters are immutable, so share one per
 * locale + options pair. Option keys are sorted so equivalent objects in a
 * different insertion order reuse the same instance.
 */
const formatterCache = new Map<string, Intl.DateTimeFormat>()

function formatterKey(lang: Lang, options: Intl.DateTimeFormatOptions): string {
  const optionsKey = Object.keys(options)
    .sort()
    .map((key) => `${key}:${String(options[key as keyof Intl.DateTimeFormatOptions])}`)
    .join('|')
  return `${locale(lang)}||${optionsKey}`
}

function cachedFormatter(lang: Lang, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = formatterKey(lang, options)
  let formatter = formatterCache.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale(lang), options)
    formatterCache.set(key, formatter)
  }
  return formatter
}

export function fmtDate(d: string | Date, lang: Lang = 'ar'): string {
  const date = typeof d === 'string' ? new Date(d) : d
  if (Number.isNaN(date.getTime())) return '—'
  return cachedFormatter(lang, DATE_OPTIONS).format(date)
}

export function fmtTime(d: string | Date, lang: Lang = 'ar'): string {
  const date = typeof d === 'string' ? new Date(d) : d
  if (Number.isNaN(date.getTime())) return '—'
  return cachedFormatter(lang, TIME_OPTIONS).format(date)
}

export function fmtDateTime(d: string | Date, lang: Lang = 'ar'): string {
  return `${fmtDate(d, lang)} · ${fmtTime(d, lang)}`
}

interface ZonedDateParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: number
}

const zonedPartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: BUSINESS_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit'
})

/** Calendar fields of `date` as seen on a Cairo wall clock. */
function zonedParts(date: Date): ZonedDateParts {
  const parts: Record<string, string> = {}
  for (const part of zonedPartsFormatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  const year = Number(parts.year)
  const month = Number(parts.month)
  const day = Number(parts.day)
  return {
    year,
    month,
    day,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  }
}

/** Cairo offset (local minus UTC) in milliseconds at the given instant. */
function zoneOffsetMs(date: Date): number {
  const p = zonedParts(date)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return asUtc - Math.floor(date.getTime() / 1000) * 1000
}

/** The instant Cairo's clock reads 00:00 on the calendar day of `d`. */
export function zonedDayStart(d: Date = new Date()): Date {
  const p = zonedParts(d)
  const utcMidnight = Date.UTC(p.year, p.month - 1, p.day)
  let guess = utcMidnight
  // One pass handles a fixed offset; the second also covers a DST change that
  // lands exactly on midnight.
  for (let i = 0; i < 2; i++) guess = utcMidnight - zoneOffsetMs(new Date(guess))
  return new Date(guess)
}

export function addDays(d: Date, days: number): Date {
  const p = zonedParts(d)
  // Noon UTC never falls on a different Cairo date, so it is a safe anchor to
  // re-resolve midnight after adding calendar days (DST-safe).
  return zonedDayStart(new Date(Date.UTC(p.year, p.month - 1, p.day + days, 12)))
}

export function startOfDay(d: Date = new Date()): Date {
  return zonedDayStart(d)
}

export function endOfDay(d: Date = new Date()): Date {
  return new Date(addDays(zonedDayStart(d), 1).getTime() - 1)
}

export function startOfWeek(d: Date = new Date()): Date {
  return addDays(zonedDayStart(d), -zonedParts(d).weekday)
}

export function startOfMonth(d: Date = new Date()): Date {
  const p = zonedParts(d)
  return zonedDayStart(new Date(Date.UTC(p.year, p.month - 1, 1, 12)))
}

export type Period = 'today' | 'yesterday' | 'week' | 'month'

export function rangeFor(period: Period): { from: Date; to: Date } {
  const now = new Date()
  const today = zonedDayStart(now)
  if (period === 'today') return { from: today, to: endOfDay(now) }
  if (period === 'yesterday') return { from: addDays(today, -1), to: new Date(today.getTime() - 1) }
  if (period === 'week') return { from: startOfWeek(now), to: endOfDay(now) }
  return { from: startOfMonth(now), to: endOfDay(now) }
}

/** Cairo calendar date (`YYYY-MM-DD`) of `d`, for date-typed RPC parameters. */
export function toCairoISODate(d: Date): string {
  const p = zonedParts(d)
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

/**
 * Cairo midnight of a `YYYY-MM-DD` calendar date. Unlike `fromISODate` this is
 * independent of the PC timezone, so a chosen report day means the same day on
 * every machine.
 */
export function zonedDateFromISO(s: string): Date {
  const [y, m, d] = s.split('-').map(Number)
  return zonedDayStart(new Date(Date.UTC(y, (m ?? 1) - 1, d ?? 1, 12)))
}

export function toISODate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function fromISODate(s: string): Date {
  const [y, m, d] = s.split('-').map(Number)
  return new Date(y, (m ?? 1) - 1, d ?? 1)
}

export function elapsedSince(iso: string, now: number = Date.now()): { minutes: number; text: string } {
  const start = new Date(iso).getTime()
  const minutes = Math.max(0, Math.floor((now - start) / 60000))
  if (minutes < 60) return { minutes, text: `${minutes} د` }
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return { minutes, text: `${h} س ${m} د` }
}

/** Receipt-facing order number: the per-day invoice number when the row has one. */
export function orderNo(order: { order_number: number; daily_number?: number | null }): number {
  return order.daily_number ?? order.order_number
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/)
  return (parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? '')
}
