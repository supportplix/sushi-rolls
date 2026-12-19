import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BUSINESS_TIME_ZONE,
  fmtDate,
  fmtDateTime,
  fmtTime,
  type Lang
} from '../src/renderer/src/lib/format'

// The app always renders Cairo wall-clock time (see BUSINESS_TIME_ZONE); the
// reference formatter must use the same zone or this test depends on where the
// machine/CI runner happens to be.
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
const localeOf = (lang: Lang): string => (lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB')

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
})

describe('cached date/time formatting', () => {
  it('produces exactly the same output as an uncached Intl.DateTimeFormat', () => {
    const date = new Date(2026, 0, 2, 10, 30, 0)
    for (const lang of ['ar', 'en'] as const) {
      expect(fmtDate(date, lang)).toBe(
        new Intl.DateTimeFormat(localeOf(lang), DATE_OPTIONS).format(date)
      )
      expect(fmtTime(date, lang)).toBe(
        new Intl.DateTimeFormat(localeOf(lang), TIME_OPTIONS).format(date)
      )
    }
  })

  it('is stable across many repeated calls and accepts strings or Date objects', () => {
    const iso = '2026-03-15T14:05:00.000Z'
    const expectedDate = fmtDate(iso, 'en')
    const expectedTime = fmtTime(iso, 'en')
    for (let i = 0; i < 50; i++) {
      expect(fmtDate(iso, 'en')).toBe(expectedDate)
      expect(fmtTime(new Date(iso), 'en')).toBe(expectedTime)
    }
  })

  it('keeps the default Arabic locale and the composed date/time output', () => {
    const date = new Date(2026, 5, 7, 8, 9, 0)
    expect(fmtDate(date)).toBe(fmtDate(date, 'ar'))
    expect(fmtTime(date)).toBe(fmtTime(date, 'ar'))
    expect(fmtDateTime(date)).toBe(`${fmtDate(date)} · ${fmtTime(date)}`)
    expect(fmtDateTime(date, 'en')).toBe(`${fmtDate(date, 'en')} · ${fmtTime(date, 'en')}`)
  })

  it('returns the placeholder for invalid inputs without allocating a formatter', async () => {
    vi.resetModules()
    const constructor = vi.spyOn(Intl, 'DateTimeFormat')
    const format = await import('../src/renderer/src/lib/format')
    constructor.mockClear()

    expect(format.fmtDate('not-a-date')).toBe('—')
    expect(format.fmtTime('not-a-date', 'en')).toBe('—')
    expect(format.fmtDateTime('not-a-date')).toBe('— · —')
    expect(constructor).not.toHaveBeenCalled()
  })

  it('constructs one formatter per locale and options pair, then reuses it', async () => {
    vi.resetModules()
    const constructor = vi.spyOn(Intl, 'DateTimeFormat')
    const format = await import('../src/renderer/src/lib/format')
    constructor.mockClear()

    for (let i = 0; i < 30; i++) {
      format.fmtDate('2026-03-15T14:05:00.000Z', 'ar')
      format.fmtDate('2026-03-15T14:05:00.000Z', 'en')
    }
    expect(constructor).toHaveBeenCalledTimes(2)
    expect(constructor.mock.calls.map(([locales]) => locales)).toEqual([
      'ar-EG-u-nu-latn',
      'en-GB'
    ])

    constructor.mockClear()
    for (let i = 0; i < 30; i++) format.fmtTime('2026-03-15T14:05:00.000Z', 'ar')
    expect(constructor).toHaveBeenCalledTimes(1)
    expect(constructor.mock.calls[0]?.[0]).toBe('ar-EG-u-nu-latn')

    // A language switch must use a distinct formatter, never a shared instance.
    constructor.mockClear()
    format.fmtTime('2026-03-15T14:05:00.000Z', 'en')
    expect(constructor).toHaveBeenCalledTimes(1)
    expect(constructor.mock.calls[0]?.[0]).toBe('en-GB')
  })
})
