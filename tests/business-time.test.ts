import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  addDays,
  endOfDay,
  fmtDate,
  rangeFor,
  startOfMonth,
  startOfWeek,
  toCairoISODate,
  zonedDayStart
} from '../src/renderer/src/lib/format'

afterEach(() => {
  vi.useRealTimers()
})

describe('Cairo business time', () => {
  it('anchors the day at Cairo midnight (UTC+2 in winter)', () => {
    // 23:30 UTC is already 01:30 the next day in Cairo.
    const d = new Date('2026-12-19T23:30:00Z')
    expect(zonedDayStart(d).toISOString()).toBe('2026-12-19T22:00:00.000Z')
    expect(toCairoISODate(d)).toBe('2026-12-20')
  })

  it('uses UTC+3 in summer', () => {
    const d = new Date('2026-07-10T10:00:00Z')
    expect(zonedDayStart(d).toISOString()).toBe('2026-07-09T21:00:00.000Z')
  })

  it('keeps calendar days stable when adding days across DST', () => {
    const start = zonedDayStart(new Date('2026-10-27T12:00:00Z'))
    expect(toCairoISODate(start)).toBe('2026-10-27')
    expect(toCairoISODate(addDays(start, 1))).toBe('2026-10-28')
    expect(toCairoISODate(addDays(start, 2))).toBe('2026-10-29')
    expect(toCairoISODate(addDays(start, 3))).toBe('2026-10-30')
    const hours = (addDays(start, 3).getTime() - addDays(start, 2).getTime()) / 3_600_000
    expect(hours === 23 || hours === 24 || hours === 25).toBe(true)
  })

  it('computes exact period boundaries on the Cairo calendar', () => {
    vi.useFakeTimers()
    // Saturday 2026-12-19 14:00 in Cairo (UTC+2).
    vi.setSystemTime(new Date('2026-12-19T12:00:00Z'))

    expect(rangeFor('today')).toEqual({
      from: new Date('2026-12-18T22:00:00.000Z'),
      to: new Date('2026-12-19T21:59:59.999Z')
    })
    expect(rangeFor('yesterday')).toEqual({
      from: new Date('2026-12-17T22:00:00.000Z'),
      to: new Date('2026-12-18T21:59:59.999Z')
    })
    // Weeks start on Sunday.
    expect(rangeFor('week').from).toEqual(new Date('2026-12-12T22:00:00.000Z'))
    expect(rangeFor('month').from).toEqual(new Date('2026-11-30T22:00:00.000Z'))
  })

  it('builds a today range that contains now and starts at Cairo midnight', () => {
    const now = new Date()
    const { from, to } = rangeFor('today')
    expect(from.getTime()).toBeLessThanOrEqual(now.getTime())
    expect(to.getTime()).toBeGreaterThanOrEqual(now.getTime())
    expect(from.toISOString()).toBe(zonedDayStart(now).toISOString())
  })

  it('orders the periods chronologically', () => {
    const today = rangeFor('today')
    const yesterday = rangeFor('yesterday')
    const week = rangeFor('week')
    const month = rangeFor('month')
    expect(yesterday.to.getTime()).toBeLessThan(today.from.getTime())
    expect(week.from.getTime()).toBeLessThanOrEqual(today.from.getTime())
    expect(month.from.getTime()).toBeLessThanOrEqual(week.from.getTime())
    expect(endOfDay().getTime()).toBeGreaterThanOrEqual(startOfMonth().getTime())
    expect(startOfWeek().getTime()).toBeLessThanOrEqual(zonedDayStart().getTime())
  })

  it('formats instants on the Cairo clock, not the machine clock', () => {
    // 22:30 UTC is the next calendar day in Cairo; the two instants must not
    // render as the same date.
    const beforeMidnight = fmtDate('2026-12-19T21:59:00Z')
    const afterMidnight = fmtDate('2026-12-19T22:01:00Z')
    expect(beforeMidnight).not.toBe(afterMidnight)
    expect(beforeMidnight).toContain('2026')
    expect(afterMidnight).toContain('2026')
  })
})
