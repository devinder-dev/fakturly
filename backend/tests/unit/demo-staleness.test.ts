// demo-staleness.test.ts — when the boot catch-up rebuilds the demo.
//
// The rule is pure (src/demo/staleness.ts), so every boundary is a fixed
// instant: no database, no waiting. Times in the names are Stockholm time;
// the instants are UTC (winter UTC+1, summer UTC+2).

import { describe, test, expect } from 'bun:test'
import { isDemoStale, demoDayOf } from '../../src/demo/staleness.ts'

const at = (iso: string) => new Date(iso)

describe('isDemoStale', () => {
  test('🩹 a broken demo (a login missing) is always stale', () => {
    expect(isDemoStale(null, at('2026-12-18T09:20:00Z'))).toBe(true)
  })

  test('the live demo found on 2026-12-18, last reset 2026-10-12, is stale', () => {
    expect(isDemoStale(at('2026-10-12T01:00:01Z'), at('2026-12-18T09:20:00Z'))).toBe(true)
  })

  test('reset today after 03:00: fresh for the rest of the night', () => {
    const reset = at('2026-12-18T09:20:00Z') // 10:20
    expect(isDemoStale(reset, at('2026-12-18T22:00:00Z'))).toBe(false) // 23:00
    expect(isDemoStale(reset, at('2026-12-19T01:59:59Z'))).toBe(false) // 02:59:59 next date
  })

  test('the turn is 03:00 Stockholm: from then on, yesterday\'s reset is stale', () => {
    const reset = at('2026-12-18T09:20:00Z') // 10:20
    expect(isDemoStale(reset, at('2026-12-19T02:00:00Z'))).toBe(true) // 03:00 CET
  })

  test('the same turn in summer (UTC+2)', () => {
    const reset = at('2026-07-01T08:00:00Z') // 10:00 CEST
    expect(isDemoStale(reset, at('2026-07-02T00:59:59Z'))).toBe(false) // 02:59:59
    expect(isDemoStale(reset, at('2026-07-02T01:00:00Z'))).toBe(true) // 03:00 CEST
  })

  test('⏰ why not "older than 24 h": a reset at 07:24 and the daily ping at 07:23 next day is stale', () => {
    const reset = at('2026-12-18T07:24:00Z')
    const nextPing = at('2026-12-19T07:23:00Z') // 23 h 59 min later
    expect(isDemoStale(reset, nextPing)).toBe(true)
  })

  test('a reset between midnight and 03:00 belongs to the PREVIOUS demo day, so a boot after 03:00 rebuilds', () => {
    const reset = at('2026-12-19T00:30:00Z') // 01:30 CET on the 19th: demo day 18th
    expect(isDemoStale(reset, at('2026-12-19T01:30:00Z'))).toBe(false) // 02:30
    expect(isDemoStale(reset, at('2026-12-19T03:00:00Z'))).toBe(true) // 04:00
  })

  test('🛡️ a lastResetAt in the future (clock skew) is never stale, or every boot would wipe', () => {
    const now = at('2026-12-18T09:20:00Z')
    expect(isDemoStale(at('2026-12-18T09:20:30Z'), now)).toBe(false) // 30 s ahead
    expect(isDemoStale(at('2026-12-20T09:20:00Z'), now)).toBe(false) // days ahead
  })
})

describe('demoDayOf', () => {
  test('turns at 03:00 Stockholm, not at midnight', () => {
    expect(demoDayOf(at('2026-12-18T22:59:59Z'))).toBe('2026-12-18') // 23:59:59
    expect(demoDayOf(at('2026-12-18T23:00:00Z'))).toBe('2026-12-18') // 00:00 next date
    expect(demoDayOf(at('2026-12-19T01:59:59Z'))).toBe('2026-12-18') // 02:59:59
    expect(demoDayOf(at('2026-12-19T02:00:00Z'))).toBe('2026-12-19') // 03:00
  })

  test('the year turns too', () => {
    expect(demoDayOf(at('2027-01-01T01:59:59Z'))).toBe('2026-12-31')
    expect(demoDayOf(at('2027-01-01T02:00:00Z'))).toBe('2027-01-01')
  })

  test('the DST nights move the turn by an hour, as documented (accepted)', () => {
    // 2027-03-28: clocks jump 02:00 CET -> 03:00 CEST. 03:00 CEST = 01:00Z,
    // still the old demo day; the turn comes at 04:00 CEST (02:00Z).
    expect(demoDayOf(at('2027-03-28T01:00:00Z'))).toBe('2027-03-27')
    expect(demoDayOf(at('2027-03-28T02:00:00Z'))).toBe('2027-03-28')
  })

  test('zero-padded, so string order is date order', () => {
    expect(demoDayOf(at('2026-03-05T12:00:00Z'))).toBe('2026-03-05')
    expect('2026-09-30' < '2026-10-01').toBe(true)
  })
})
