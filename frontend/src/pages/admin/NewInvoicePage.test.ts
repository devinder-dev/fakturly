// NewInvoicePage.test.ts — the default due date: today plus the company's
// payment terms, in the admin's own time zone.

import { describe, test, expect } from 'vitest'
import { defaultDueDate } from './NewInvoicePage.tsx'

describe('defaultDueDate', () => {
  test('today plus the payment terms', () => {
    expect(defaultDueDate(14, new Date(2026, 11, 10, 12, 0))).toBe('2026-12-24')
    expect(defaultDueDate(0, new Date(2026, 11, 10, 12, 0))).toBe('2026-12-10')
  })

  test('just after midnight it is already today — not UTC\'s yesterday', () => {
    // 00:30 local time: in Sweden, UTC is still on the 9th.
    expect(defaultDueDate(30, new Date(2026, 11, 10, 0, 30))).toBe('2027-01-09')
  })
})
