// NewInvoicePage.test.ts — the default due date: today plus the company's
// payment terms, on Stockholm's calendar whatever zone the browser is in.
//
// Every input is a fixed instant (an ISO string with Z), never
// `new Date(2026, 11, 10)`: that constructor reads the TEST MACHINE's zone,
// so a test written in Stockholm would mean something else on a CI runner
// in UTC. And because this machine may itself be in Stockholm — where a
// version that forgot the zone would still pass — each instant is also
// judged with the process's TZ set to zones far from Sweden.
//
// Does setting TZ at run time really move the zone, in Vitest's worker?
// Node re-reads TZ on assignment in the main thread of a process; whether a
// worker does is not something to assume (round 10). So every switch is
// PROVED before the check runs: the offset of a fixed instant must be the
// zone's. Were the switch a no-op, these tests would fail, not pass
// quietly.
//
// …and the module is loaded AGAIN in each zone, as a browser there would
// load it. A switch after loading is too late for anything the module
// builds once: a formatter made at load keeps the zone it was made in, and
// a mutant that dropped the formatter's timeZone survived round 10 that
// way — on a test machine in Stockholm, every "zone" was Stockholm.

import { describe, test, expect, afterEach, vi } from 'vitest'

type DefaultDueDate = typeof import('./NewInvoicePage.tsx').defaultDueDate

const originalTZ = process.env.TZ

afterEach(() => {
  // Node re-reads TZ when it is assigned, so this restores the clock's zone.
  if (originalTZ === undefined) delete process.env.TZ
  else process.env.TZ = originalTZ
})

/**
 * The same instant, judged as if the browser were in each of these zones —
 * with each zone's offset at 2026-12-10 12:00 UTC, in getTimezoneOffset's
 * minutes (UTC minus local: west is positive).
 */
const BROWSER_ZONES: Array<[zone: string, offsetMinutes: number]> = [
  ['UTC', 0],
  ['America/Los_Angeles', 480],
  ['Pacific/Kiritimati', -840],
  ['Europe/Stockholm', -60]
]
const PROBE = new Date('2026-12-10T12:00:00Z')

async function inEveryZone(check: (defaultDueDate: DefaultDueDate) => void) {
  for (const [zone, offsetMinutes] of BROWSER_ZONES) {
    process.env.TZ = zone
    // The proof that the zone moved — without it, a no-op switch would make
    // all four rounds the machine's own zone and the test would mean less
    // than it says.
    expect(PROBE.getTimezoneOffset(), `TZ=${zone} did not take effect`).toBe(offsetMinutes)
    // A browser in this zone loads the page in it.
    vi.resetModules()
    const { defaultDueDate } = await import('./NewInvoicePage.tsx')
    check(defaultDueDate)
  }
}

describe('defaultDueDate', () => {
  test('today plus the payment terms', async () => {
    await inEveryZone((defaultDueDate) => {
      expect(defaultDueDate(14, new Date('2026-12-10T11:00:00Z'))).toBe('2026-12-24')
      expect(defaultDueDate(0, new Date('2026-12-10T11:00:00Z'))).toBe('2026-12-10')
    })
  })

  test('23:30 UTC on the 9th is already the 10th in Stockholm — in winter', async () => {
    // 00:30 in Stockholm (UTC+1). UTC, and Los Angeles, are still on the 9th.
    await inEveryZone((defaultDueDate) => {
      expect(defaultDueDate(30, new Date('2026-12-09T23:30:00Z'))).toBe('2027-01-09')
    })
  })

  test('…and 22:30 UTC on 30 June is already 1 July in summer', async () => {
    // 00:30 in Stockholm (UTC+2, summer time).
    await inEveryZone((defaultDueDate) => {
      expect(defaultDueDate(0, new Date('2026-06-30T22:30:00Z'))).toBe('2026-07-01')
    })
  })

  test('late in the evening it is still today in Stockholm, even where tomorrow has begun', async () => {
    // 23:30 in Stockholm on the 10th; Kiritimati (UTC+14) is on the 11th.
    await inEveryZone((defaultDueDate) => {
      expect(defaultDueDate(30, new Date('2026-12-10T22:30:00Z'))).toBe('2027-01-09')
    })
  })

  test('the clocks changing in between does not move the date', async () => {
    // 23:30 Stockholm time on 20 March, 14 days across the spring-forward
    // night (29 March); and on 20 October, across the autumn one (25 Oct).
    await inEveryZone((defaultDueDate) => {
      expect(defaultDueDate(14, new Date('2026-03-20T22:30:00Z'))).toBe('2026-04-03')
      expect(defaultDueDate(14, new Date('2026-10-20T21:30:00Z'))).toBe('2026-11-03')
    })
  })
})
