// NewInvoicePage.test.ts — the default due date: today plus the company's
// payment terms, on Stockholm's calendar whatever zone the browser is in.
//
// Every input is a fixed instant (an ISO string with Z), never
// `new Date(2026, 11, 10)`: that constructor reads the TEST MACHINE's zone,
// so a test written in Stockholm would mean something else on a CI runner
// in UTC. And because this machine may itself be in Stockholm — where a
// version that forgot the zone would still pass — each instant is also
// judged with the process's TZ set to zones far from Sweden.

import { describe, test, expect, afterEach } from 'vitest'
import { defaultDueDate } from './NewInvoicePage.tsx'

const originalTZ = process.env.TZ

afterEach(() => {
  // Node re-reads TZ when it is assigned, so this restores the clock's zone.
  if (originalTZ === undefined) delete process.env.TZ
  else process.env.TZ = originalTZ
})

/** The same instant, judged as if the browser were in each of these zones. */
const BROWSER_ZONES = ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Europe/Stockholm']

function inEveryZone(check: () => void) {
  for (const zone of BROWSER_ZONES) {
    process.env.TZ = zone
    check()
  }
}

describe('defaultDueDate', () => {
  test('today plus the payment terms', () => {
    inEveryZone(() => {
      expect(defaultDueDate(14, new Date('2026-12-10T11:00:00Z'))).toBe('2026-12-24')
      expect(defaultDueDate(0, new Date('2026-12-10T11:00:00Z'))).toBe('2026-12-10')
    })
  })

  test('23:30 UTC on the 9th is already the 10th in Stockholm — in winter', () => {
    // 00:30 in Stockholm (UTC+1). UTC, and Los Angeles, are still on the 9th.
    inEveryZone(() => {
      expect(defaultDueDate(30, new Date('2026-12-09T23:30:00Z'))).toBe('2027-01-09')
    })
  })

  test('…and 22:30 UTC on 30 June is already 1 July in summer', () => {
    // 00:30 in Stockholm (UTC+2, summer time).
    inEveryZone(() => {
      expect(defaultDueDate(0, new Date('2026-06-30T22:30:00Z'))).toBe('2026-07-01')
    })
  })

  test('late in the evening it is still today in Stockholm, even where tomorrow has begun', () => {
    // 23:30 in Stockholm on the 10th; Kiritimati (UTC+14) is on the 11th.
    inEveryZone(() => {
      expect(defaultDueDate(30, new Date('2026-12-10T22:30:00Z'))).toBe('2027-01-09')
    })
  })

  test('the clocks changing in between does not move the date', () => {
    // 23:30 Stockholm time on 20 March, 14 days across the spring-forward
    // night (29 March); and on 20 October, across the autumn one (25 Oct).
    inEveryZone(() => {
      expect(defaultDueDate(14, new Date('2026-03-20T22:30:00Z'))).toBe('2026-04-03')
      expect(defaultDueDate(14, new Date('2026-10-20T21:30:00Z'))).toBe('2026-11-03')
    })
  })
})
