// reminders.test.ts — the statutory reminder fee, charged once.

import { describe, test, expect, beforeAll, afterAll, spyOn } from 'bun:test'
import type { FastifyInstance } from 'fastify'
import {
  buildTestApp,
  createTestUser,
  createTestOrganization,
  clientUserId,
  loginAs,
  authed,
  clearRateLimits,
  cleanupUsers,
  cleanupOrganizations,
  uniqueSuffix,
  prisma,
  redis
} from '../helpers.ts'
import { VatRate, REMINDER_FEE_ORE, totalDueOre } from '../../src/lib/money.ts'
import { getEmailQueue, closeQueues } from '../../src/jobs/queues.ts'
import { processEmailJob } from '../../src/jobs/workers/email.worker.ts'
import * as invoiceRepository from '../../src/repositories/invoice.repository.ts'
import type { Job } from 'bullmq'
import type { EmailJobData } from '../../src/jobs/queues.ts'

let app: FastifyInstance
let organizationId: string
const suffix = uniqueSuffix()
const ADMIN_EMAIL = `rem-admin-${suffix}@fakturly.se`

let adminToken: string
let clientId: string
const userIds: string[] = []
const asAdmin = () => authed(app, adminToken)

beforeAll(async () => {
  app = await buildTestApp()
  organizationId = (await createTestOrganization()).id
  userIds.push((await createTestUser(organizationId, ADMIN_EMAIL, 'ADMIN')).id)
  adminToken = (await loginAs(app, ADMIN_EMAIL, '198.51.100.160')).accessToken

  const created = await asAdmin()('POST', '/clients', {
    email: `rem-kund-${suffix}@kund.se`,
    name: 'Påminnelse AB'
  })
  clientId = created.json().client.id
  userIds.push((await clientUserId(created.json().client.id)))
})

afterAll(async () => {
  // Reminders enqueue email jobs. No worker runs in tests, so drain them
  // rather than leave them for the dev server to pick up later.
  await getEmailQueue().drain()
  await closeQueues()
  await cleanupUsers(userIds)
  await cleanupOrganizations([organizationId])
  await clearRateLimits()
})

async function issue() {
  const created = await asAdmin()('POST', '/invoices', {
    clientId,
    dueDate: '2026-01-01T00:00:00.000Z',
    items: [{ description: 'Arbete', quantity: 1, unitPriceOre: 100_000, vatRate: VatRate.STANDARD }]
  })
  const sent = await asAdmin()('POST', `/invoices/${created.json().invoice.id}/send`)
  return sent.json().invoice as { id: string; invoiceNumber: string; grossTotalOre: number }
}

describe('POST /invoices/:id/reminder', () => {
  test('🔑 the first reminder charges 60 kr, with a ledger row', async () => {
    const invoice = await issue()
    const res = await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)

    expect(res.statusCode).toBe(200)
    expect(res.json().feeCharged).toBe(true)
    expect(res.json().invoice.reminderFeeOre).toBe(REMINDER_FEE_ORE)
    expect(res.json().invoice.reminderSentAt).not.toBeNull()
    expect(res.json().invoice.totalDueOre).toBe(invoice.grossTotalOre + REMINDER_FEE_ORE)

    const rows = await prisma.transaction.findMany({ where: { invoiceId: invoice.id, type: 'REMINDER_FEE_ADDED' } })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.amountOre).toBe(6_000)
  })

  test('🔑 a second reminder, a day later, sends again but charges nothing more', async () => {
    const invoice = await issue()
    await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)
    await prisma.invoice.update({
      where: { id: invoice.id },
      data: { reminderSentAt: new Date(Date.now() - 25 * 60 * 60 * 1000) }
    })
    const again = await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)

    expect(again.statusCode).toBe(200)
    expect(again.json().feeCharged).toBe(false)
    expect(again.json().invoice.reminderFeeOre).toBe(REMINDER_FEE_ORE)

    const rows = await prisma.transaction.count({ where: { invoiceId: invoice.id, type: 'REMINDER_FEE_ADDED' } })
    expect(rows).toBe(1)
    // Lag (1981:739): one fee per debt. The "once" lives in the WHERE clause,
    // so two simultaneous clicks cannot both charge.
  })

  test('🔑 at most one reminder a day: the second at once is 429 — no stamp moved, no email, no audit row', async () => {
    const invoice = await issue()
    expect((await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)).statusCode).toBe(200)
    const first = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    const budget = `fakturly:org:customer-emails:${organizationId}:${new Date().toISOString().slice(0, 10)}`
    const spentBefore = await redis.get(budget)

    const again = await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)
    expect(again.statusCode).toBe(429)
    expect(again.json().error.message).toBe(
      'En påminnelse har redan skickats för fakturan det senaste dygnet. Försök igen senare.'
    )
    const retryAfter = Number(again.headers['retry-after'])
    expect(retryAfter).toBeGreaterThan(23 * 60 * 60)
    expect(retryAfter).toBeLessThanOrEqual(24 * 60 * 60)
    // Refused before it costs anything: the day's email budget is untouched.
    expect(await redis.get(budget)).toBe(spentBefore)

    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).reminderSentAt).toEqual(
      first.reminderSentAt
    )
    expect(await prisma.auditLog.count({ where: { action: 'REMINDER_SENT', resourceId: invoice.id } })).toBe(1)
    const queued = await getEmailQueue().getJobs(['waiting', 'delayed'])
    expect(queued.filter((job) => job.data.invoiceId === invoice.id && job.data.kind === 'payment-reminder')).toHaveLength(1)
  })

  test('🏁 two clicks at once: one reminder — the 24-hour gap is in the write itself', async () => {
    const invoice = await issue()
    await asAdmin()('POST', `/invoices/${invoice.id}/reminder`) // the fee, a day ago:
    await prisma.invoice.update({
      where: { id: invoice.id },
      data: { reminderSentAt: new Date(Date.now() - 25 * 60 * 60 * 1000) }
    })
    const now = new Date()
    const results = await Promise.all([
      invoiceRepository.markReminderSent(organizationId, invoice.id, now),
      invoiceRepository.markReminderSent(organizationId, invoice.id, now)
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  test('🔑 reminders count toward the 200 customer emails a day — over it, no fee and no email', async () => {
    const invoice = await issue()
    const day = new Date().toISOString().slice(0, 10)
    await redis.set(`fakturly:org:customer-emails:${organizationId}:${day}`, '200', 'EX', 60)
    try {
      const res = await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)
      expect(res.statusCode).toBe(429)
      const after = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
      expect(after.reminderFeeOre).toBe(0)
      expect(after.reminderSentAt).toBeNull()
    } finally {
      await clearRateLimits()
    }
    expect((await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)).statusCode).toBe(200)
  })

  test('the reminder email is queued, and states the fee', async () => {
    const invoice = await issue()
    await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)

    const waiting = await getEmailQueue().getJobs(['waiting', 'delayed'])
    const mine = waiting.find((job) => job.data.invoiceId === invoice.id)
    expect(mine?.data.kind).toBe('payment-reminder')

    // Run the worker's function directly, as the worker would.
    const result = await processEmailJob({ data: mine!.data } as Job<EmailJobData>)
    expect(result).toEqual({ sent: 'payment-reminder', invoiceNumber: invoice.invoiceNumber })

    const log = await prisma.emailLog.findFirst({ where: { invoiceId: invoice.id, type: 'REMINDER' } })
    expect(log).not.toBeNull()
  })

  test('the payment link charges gross + fee', async () => {
    const invoice = await issue()
    await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)

    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    expect(totalDueOre(stored)).toBe(invoice.grossTotalOre + REMINDER_FEE_ORE)

    const link = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
    expect(link.statusCode).toBe(201)
  })

  test('a PAID invoice cannot be reminded', async () => {
    const invoice = await issue()
    await invoiceRepository.markPaid(organizationId, invoice.id, { stripePaymentId: `pi_rem_${suffix}`, amountOre: invoice.grossTotalOre })
    const res = await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)
    expect(res.statusCode).toBe(422)
  })

  test('a DRAFT cannot be reminded', async () => {
    const created = await asAdmin()('POST', '/invoices', {
      clientId,
      dueDate: '2026-01-01T00:00:00.000Z',
      items: [{ description: 'X', quantity: 1, unitPriceOre: 1_000, vatRate: VatRate.STANDARD }]
    })
    const res = await asAdmin()('POST', `/invoices/${created.json().invoice.id}/reminder`)
    expect(res.statusCode).toBe(422)
  })

  test('crediting a reminded invoice writes the fee off', async () => {
    const invoice = await issue()
    await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)
    await asAdmin()('POST', `/invoices/${invoice.id}/credit-note`)

    const ledger = await prisma.transaction.findMany({ where: { invoiceId: invoice.id } })
    expect(ledger.map((r) => r.type)).toContain('REMINDER_FEE_WAIVED')
    expect(ledger.reduce((sum, r) => sum + r.amountOre, 0)).toBe(0)
  })

  test('sending an invoice emails the customer', async () => {
    const invoice = await issue()
    const log = await prisma.emailLog.findFirst({ where: { invoiceId: invoice.id, type: 'INVOICE_SENT' } })
    expect(log).not.toBeNull()
    // Wired up in this phase — before it, "send" changed the status and
    // nobody was told.
  })

  test('REMINDER_SENT is audited', async () => {
    const invoice = await issue()
    await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)
    const entry = await prisma.auditLog.findFirst({ where: { action: 'REMINDER_SENT', resourceId: invoice.id } })
    expect(entry).not.toBeNull()
  })
})

describe('🏁 paid while the reminder is on its way', () => {
  // The service checks the status, then writes. If the customer pays in
  // between, both writes must refuse by themselves (each guards on
  // SENT/OVERDUE in its WHERE) and the service must send nothing. spyOn puts
  // the payment exactly into that gap, so the race happens every run.

  test('markReminderSent refuses an invoice that is no longer outstanding', async () => {
    const invoice = await issue()
    await asAdmin()('POST', `/invoices/${invoice.id}/reminder`) // the one fee
    await invoiceRepository.markPaid(organizationId, invoice.id, {
      stripePaymentId: `pi_rem_direct_${suffix}`,
      amountOre: invoice.grossTotalOre + REMINDER_FEE_ORE
    })
    const before = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })

    expect(await invoiceRepository.markReminderSent(organizationId, invoice.id, new Date())).toBe(false)
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).reminderSentAt).toEqual(
      before.reminderSentAt
    )
  })

  test('422 like any paid invoice — no fee, no stamp, no email, no audit row', async () => {
    const invoice = await issue()
    const realCharge = invoiceRepository.chargeReminderFee
    const spy = spyOn(invoiceRepository, 'chargeReminderFee').mockImplementation(async (...args) => {
      // The customer pays right now: after the service's status check,
      // before either reminder write.
      await invoiceRepository.markPaid(organizationId, invoice.id, {
        stripePaymentId: `pi_rem_race_${suffix}`,
        amountOre: invoice.grossTotalOre
      })
      return realCharge(...args)
    })

    try {
      const res = await asAdmin()('POST', `/invoices/${invoice.id}/reminder`)
      expect(res.statusCode).toBe(422)
      expect(res.json().error.message).toBe('En faktura med status PAID kan inte påminnas')
    } finally {
      spy.mockRestore()
    }

    const after = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    expect(after.reminderFeeOre).toBe(0)
    expect(after.reminderSentAt).toBeNull()
    expect(await prisma.transaction.count({ where: { invoiceId: invoice.id, type: 'REMINDER_FEE_ADDED' } })).toBe(0)
    expect(await prisma.auditLog.count({ where: { action: 'REMINDER_SENT', resourceId: invoice.id } })).toBe(0)
    const queued = await getEmailQueue().getJobs(['waiting', 'delayed'])
    expect(queued.some((job) => job.data.invoiceId === invoice.id && job.data.kind === 'payment-reminder')).toBe(false)
  })
})
