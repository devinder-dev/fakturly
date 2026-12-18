// send-limits.test.ts — the counters behind every email a seller can cause.
//
// Against the real Redis, because what is tested is Redis's behaviour under
// our script: one atomic step, an expiry that is always there, a window
// that refused tries do not extend.

import { describe, test, expect, afterAll } from 'bun:test'
import { redis, uniqueSuffix } from '../helpers.ts'
import {
  spend,
  spendChangeNotice,
  spendInvoiceEmail,
  secondsUntilTomorrow,
  CHANGE_NOTICES_PER_DAY,
  INVOICE_EMAILS_PER_CUSTOMER_PER_DAY
} from '../../src/services/sendLimits.service.ts'
import { RateLimitError } from '../../src/lib/errors.ts'

const suffix = uniqueSuffix()
const key = (name: string) => `fakturly:test:limits:${suffix}:${name}`

afterAll(async () => {
  const keys = await redis.keys(`fakturly:test:limits:${suffix}:*`)
  if (keys.length > 0) await redis.del(...keys)
  const notices = await redis.keys(`fakturly:org:change-notices:org_limits_${suffix}:*`)
  if (notices.length > 0) await redis.del(...notices)
  const invoices = await redis.keys(`fakturly:org:invoice-emails:org_limits_${suffix}*`)
  if (invoices.length > 0) await redis.del(...invoices)
})

describe('spend', () => {
  test('the first hit starts the window: the counter always has an expiry', async () => {
    await spend(key('fresh'), 3, 600)
    const ttl = await redis.ttl(key('fresh'))
    expect(ttl).toBeGreaterThan(590)
    expect(ttl).toBeLessThanOrEqual(600)
  })

  test('later hits do not extend the window', async () => {
    await spend(key('fixed'), 10, 600)
    await redis.expire(key('fixed'), 100)
    await spend(key('fixed'), 10, 600)
    expect(await redis.ttl(key('fixed'))).toBeLessThanOrEqual(100)
  })

  test('🔑 a counter left without an expiry heals on its next use — it can never block for ever', async () => {
    await redis.set(key('stuck'), '7') // what a lost EXPIRE used to leave behind
    expect(await redis.ttl(key('stuck'))).toBe(-1)
    await spend(key('stuck'), 100, 600)
    expect(await redis.ttl(key('stuck'))).toBeGreaterThan(0)
  })

  test('over the limit: 429 with the REAL time left and the given message', async () => {
    await spend(key('full'), 1, 600)
    await redis.expire(key('full'), 42)
    const error = await spend(key('full'), 1, 600, 'Slut för i dag').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RateLimitError)
    expect((error as RateLimitError).retryAfterSeconds).toBeLessThanOrEqual(42)
    expect((error as RateLimitError).retryAfterSeconds).toBeGreaterThan(30)
    expect((error as RateLimitError).message).toBe('Slut för i dag')
  })

  test('🏁 twenty at once, limit five: exactly five pass', async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => spend(key('race'), 5, 600)))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5)
  })
})

describe('spendChangeNotice', () => {
  test(`allows ${CHANGE_NOTICES_PER_DAY} a day, then says no — without throwing`, async () => {
    const organizationId = `org_limits_${suffix}`
    const answers: boolean[] = []
    for (let i = 0; i < CHANGE_NOTICES_PER_DAY + 2; i++) answers.push(await spendChangeNotice(organizationId))
    expect(answers).toEqual([...Array(CHANGE_NOTICES_PER_DAY).fill(true), false, false])
  })
})

describe('daily budgets', () => {
  test('reset at UTC midnight — Retry-After is the time until then, not the key\'s two-day TTL', () => {
    expect(secondsUntilTomorrow(new Date('2026-12-09T23:59:30.000Z'))).toBe(30)
    expect(secondsUntilTomorrow(new Date('2026-12-09T00:00:00.000Z'))).toBe(86_400)
    expect(secondsUntilTomorrow(new Date('2026-12-31T12:00:00.500Z'))).toBe(43_200)
  })

  test('🔑 invoice emails: a customer\'s cap refuses first, without spending the organization\'s day', async () => {
    const organizationId = `org_limits_${suffix}`
    const day = new Date().toISOString().slice(0, 10)
    const perCustomer = `fakturly:org:invoice-emails:${organizationId}:client:c_full:${day}`
    const perOrganization = `fakturly:org:invoice-emails:${organizationId}:${day}`
    await redis.set(perCustomer, String(INVOICE_EMAILS_PER_CUSTOMER_PER_DAY), 'EX', 600)

    const error = await spendInvoiceEmail(organizationId, 'c_full').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RateLimitError)
    const retryAfter = (error as RateLimitError).retryAfterSeconds
    expect(Math.abs(retryAfter - secondsUntilTomorrow())).toBeLessThanOrEqual(2)
    expect(await redis.get(perOrganization)).toBeNull()

    // Another customer of the same seller is unaffected.
    await spendInvoiceEmail(organizationId, 'c_other')
    expect(await redis.get(perOrganization)).toBe('1')
  })
})
