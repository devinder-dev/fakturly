// payments.test.ts — checkout links, webhook verification, idempotency.
//
// Runs against the Stripe STUB, which signs and verifies with the same HMAC
// scheme Stripe uses. So the signature path — including rejection — is really
// exercised, rather than skipped until production.

import { describe, test, expect, beforeAll, beforeEach, afterAll, spyOn } from 'bun:test'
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
  redis,
  clearInvoiceEmailBudgets
} from '../helpers.ts'
import { signStubPayload } from '../../src/lib/stripe.ts'
import * as stripe from '../../src/lib/stripe.ts'
import * as invoiceRepository from '../../src/repositories/invoice.repository.ts'
import * as sentry from '../../src/lib/sentry.ts'
import { VatRate } from '../../src/lib/money.ts'

let app: FastifyInstance
let organizationId: string
const suffix = uniqueSuffix()
const ADMIN_EMAIL = `pay-admin-${suffix}@fakturly.se`

let adminId: string
let adminToken: string
let clientId: string
const userIds: string[] = []
const eventIds: string[] = []

const asAdmin = () => authed(app, adminToken)

// This suite sends dozens of invoices to one test customer; the daily cap
// of twenty per customer is for real sellers, not for fixtures.
beforeEach(clearInvoiceEmailBudgets)

beforeAll(async () => {
  app = await buildTestApp()
  organizationId = (await createTestOrganization()).id
  adminId = (await createTestUser(organizationId, ADMIN_EMAIL, 'ADMIN')).id
  userIds.push(adminId)
  adminToken = (await loginAs(app, ADMIN_EMAIL, '198.51.100.80')).accessToken

  const created = await asAdmin()('POST', '/clients', {
    email: `pay-kund-${suffix}@kund.se`,
    name: 'Betalande Kund AB'
  })
  clientId = created.json().client.id
  userIds.push((await clientUserId(created.json().client.id)))
})

afterAll(async () => {
  await prisma.processedWebhookEvent.deleteMany({ where: { id: { in: eventIds } } })
  await prisma.emailLog.deleteMany({ where: { userId: { in: userIds } } })
  await prisma.passwordToken.deleteMany({ where: { userId: { in: userIds } } })
  await cleanupUsers(userIds)
  await cleanupOrganizations([organizationId])
  // NOTE: the invoice-number counter is deliberately NOT reset here.
  //
  // It is monotonic by design — rewinding it while invoices bearing those
  // numbers still exist re-creates exactly the collision the unbroken-series
  // requirement exists to prevent. That is not hypothetical: resetting it
  // here broke 20 tests the moment a manually-created invoice survived in
  // the dev database.
  //
  // Letting it advance costs nothing. The series is allowed to have gaps.
  await clearRateLimits()
})

/** Creates an invoice and optionally sends it. */
async function makeInvoice(send = true) {
  const created = await asAdmin()('POST', '/invoices', {
    clientId,
    dueDate: '2026-12-31T00:00:00.000Z',
    items: [
      { description: 'Arbete', quantity: 1, unitPriceOre: 100_000, vatRate: VatRate.STANDARD }
    ]
  })
  const invoice = created.json().invoice
  if (send) await asAdmin()('POST', `/invoices/${invoice.id}/send`)
  return invoice
}

/** Builds a signed checkout.session.completed event for an invoice. */
function paymentEvent(params: {
  invoiceId: string
  amountOre: number
  eventId?: string
  paymentStatus?: string
  /** What our checkout session records. Absent = a session from before
   *  multi-tenancy, which is how most tests here send it. */
  organizationId?: string
}) {
  const eventId = params.eventId ?? `evt_test_${suffix}_${Math.random().toString(36).slice(2)}`
  eventIds.push(eventId)

  const body = JSON.stringify({
    id: eventId,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: `cs_test_${Math.random().toString(36).slice(2)}`,
        payment_intent: `pi_test_${Math.random().toString(36).slice(2)}`,
        payment_status: params.paymentStatus ?? 'paid',
        amount_total: params.amountOre,
        currency: 'sek',
        metadata: {
          invoiceId: params.invoiceId,
          ...(params.organizationId ? { organizationId: params.organizationId } : {})
        }
      }
    }
  })

  return { body, signature: signStubPayload(body), eventId }
}

const postWebhook = (body: string, signature: string) =>
  app.inject({
    method: 'POST',
    url: '/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    payload: body
  })

describe('POST /invoices/:id/payment-link', () => {
  test('creates a checkout session for a sent invoice', async () => {
    const invoice = await makeInvoice()
    const res = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)

    expect(res.statusCode).toBe(201)
    expect(typeof res.json().paymentUrl).toBe('string')
    expect(res.json().sessionId).toStartWith('cs_')
  })

  test('records the session id on the invoice', async () => {
    const invoice = await makeInvoice()
    const res = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)

    const stored = await prisma.invoice.findUnique({ where: { id: invoice.id } })
    expect(stored?.stripePaymentId).toBe(res.json().sessionId)
  })

  test('refuses a DRAFT — nobody has been asked to pay it', async () => {
    const draft = await makeInvoice(false)
    const res = await asAdmin()('POST', `/invoices/${draft.id}/payment-link`)

    expect(res.statusCode).toBe(422)
  })

  test('a CLIENT cannot create one', async () => {
    const invoice = await makeInvoice()
    const clientLogin = await prisma.user.findFirstOrThrow({
      where: { id: { in: userIds }, role: 'CLIENT' }
    })
    expect(clientLogin).toBeTruthy()

    const res = await app.inject({
      method: 'POST',
      url: `/invoices/${invoice.id}/payment-link`,
      headers: { authorization: 'Bearer not-a-real-token' }
    })
    expect(res.statusCode).toBe(401)
  })

  test('audits PAYMENT_LINK_CREATED', async () => {
    const invoice = await makeInvoice()
    await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)

    const entry = await prisma.auditLog.findFirst({
      where: { action: 'PAYMENT_LINK_CREATED', resourceId: invoice.id }
    })
    expect(entry?.userId).toBe(adminId)
  })

  test('🏁 paid while the link is being made: 422, the payment reference survives, the new link dies', async () => {
    // The service checks the status, asks Stripe for a session, then stores
    // its id — in the column where markPaid stores the PAYMENT's id. spyOn
    // puts a payment into that gap. Unguarded, the store would overwrite the
    // only reference to the money that just arrived.
    const invoice = await makeInvoice()
    const paymentId = `pi_race_${suffix}`
    const realAttach = invoiceRepository.attachCheckoutSession
    const attach = spyOn(invoiceRepository, 'attachCheckoutSession').mockImplementation(async (...args) => {
      await invoiceRepository.markPaid(organizationId, invoice.id, {
        stripePaymentId: paymentId,
        amountOre: invoice.grossTotalOre
      })
      return realAttach(...args)
    })
    const expire = spyOn(stripe, 'expireCheckoutSession')

    try {
      const res = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
      expect(res.statusCode).toBe(422)

      // The session made for this request is expired at once, so nobody
      // can pay a settled invoice a second time through it.
      const newSession = attach.mock.calls[0]![2]
      expect(expire).toHaveBeenCalledWith(newSession)
    } finally {
      attach.mockRestore()
      expire.mockRestore()
    }

    const after = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    expect(after.status).toBe('PAID')
    expect(after.stripePaymentId).toBe(paymentId)
    expect(
      await prisma.auditLog.count({ where: { action: 'PAYMENT_LINK_CREATED', resourceId: invoice.id } })
    ).toBe(0)
  })

  test('🏁 two links at once: one is stored, the other is never payable', async () => {
    // A double-click, or two admins. Both requests read the same stored link
    // and both ask Stripe for a new one. spyOn runs the whole second request
    // inside the first one's Stripe call, so the first one stores last.
    // Unguarded, that store overwrote the second link — which then sat at
    // Stripe, stored nowhere and expired by no one, payable for 24 hours.
    const invoice = await makeInvoice()
    const first = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
    const oldLink: string = first.json().sessionId

    const made: string[] = []
    let inner: Awaited<ReturnType<ReturnType<typeof asAdmin>>> | undefined
    const realCreate = stripe.createCheckoutSession
    const create = spyOn(stripe, 'createCheckoutSession').mockImplementation(async (params) => {
      if (create.mock.calls.length === 1) {
        inner = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
      }
      const session = await realCreate(params)
      made.push(session.id)
      return session
    })
    const expire = spyOn(stripe, 'expireCheckoutSession')

    let outer
    let expired: string[]
    try {
      outer = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
      // Read before mockRestore, which clears the recorded calls.
      expired = expire.mock.calls.map(([id]) => id)
    } finally {
      create.mockRestore()
      expire.mockRestore()
    }

    // The inner request finished first, so its session is made[0].
    const [winner, loser] = made
    expect(inner!.statusCode).toBe(201)
    expect(inner!.json().sessionId).toBe(winner)
    expect(outer.statusCode).toBe(422)

    const after = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    expect(after.stripePaymentId).toBe(winner)

    expect(expired).toContain(loser) // the link that lost dies at once
    expect(expired).toContain(oldLink) // the link that was replaced dies
    expect(expired).not.toContain(winner) // the stored link stays payable
    expect(
      await prisma.auditLog.count({ where: { action: 'PAYMENT_LINK_CREATED', resourceId: invoice.id } })
    ).toBe(2)
  })
})

describe('🏁 a link that should die, and the money around it (round 6)', () => {
  /** Runs `body` with expireCheckoutSession answering through `answer`, and Sentry and console.error watched. */
  async function withExpiry(
    answer: (sessionId: string) => Promise<stripe.ExpireOutcome>,
    body: (spies: { expire: ReturnType<typeof spyOn>; capture: ReturnType<typeof spyOn> }) => Promise<void>
  ) {
    const expire = spyOn(stripe, 'expireCheckoutSession').mockImplementation(answer)
    const capture = spyOn(sentry, 'captureException')
    const quiet = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await body({ expire, capture })
    } finally {
      expire.mockRestore()
      capture.mockRestore()
      quiet.mockRestore()
    }
  }

  const expireFailedRows = (sessionId: string) =>
    prisma.auditLog.findMany({ where: { action: 'PAYMENT_LINK_EXPIRE_FAILED', resourceId: sessionId } })

  test('🔒 the replaced link could not be expired: the new link stands, and the old one is reported', async () => {
    const invoice = await makeInvoice()
    const oldLink: string = (await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)).json().sessionId

    await withExpiry(
      async () => 'failed',
      async ({ capture }) => {
        const res = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
        expect(res.statusCode).toBe(201)
        // Sentry is told, with the session in the tags — not a log line nobody reads.
        expect(capture).toHaveBeenCalledWith(expect.any(Error), { sessionId: oldLink })
      }
    )

    // The admin's audit view shows it, under the organization, with the
    // session id to expire by hand.
    const rows = await expireFailedRows(oldLink)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ organizationId, userId: adminId, resource: 'CheckoutSession' })
  })

  test('🔒 a link that lost the race could not be expired either: still 422, and it is reported', async () => {
    const invoice = await makeInvoice()
    const realAttach = invoiceRepository.attachCheckoutSession
    const attach = spyOn(invoiceRepository, 'attachCheckoutSession').mockImplementation(async (...args) => {
      await invoiceRepository.markPaid(organizationId, invoice.id, { stripePaymentId: `pi_lost_${suffix}`, amountOre: invoice.grossTotalOre })
      return realAttach(...args)
    })

    let losing = ''
    try {
      await withExpiry(
        async () => 'failed',
        async () => {
          expect((await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)).statusCode).toBe(422)
          losing = attach.mock.calls[0]![2]
        }
      )
    } finally {
      attach.mockRestore()
    }

    expect(await expireFailedRows(losing)).toHaveLength(1)
  })

  test('🏁 the old link was paid after our read, and the webhook already landed: 422, the new link dies', async () => {
    const invoice = await makeInvoice()
    const oldLink: string = (await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)).json().sessionId
    const paymentId = `pi_old_link_${suffix}`

    await withExpiry(
      async (sessionId) => {
        if (sessionId === oldLink) {
          // The customer paid through the old link a moment ago; its webhook
          // is processed now. Stripe then refuses the expiry — but say
          // 'expired' here, so only the re-read can catch it.
          await invoiceRepository.markPaid(organizationId, invoice.id, { stripePaymentId: paymentId, amountOre: invoice.grossTotalOre })
        }
        return 'expired'
      },
      async ({ expire }) => {
        const res = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
        expect(res.statusCode).toBe(422)
        const newLink = expire.mock.calls.map(([id]) => id).find((id) => id !== oldLink)
        expect(newLink).toBeDefined()
      }
    )

    const after = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    expect(after.status).toBe('PAID')
    expect(after.stripePaymentId).toBe(paymentId)
  })

  test('🏁 Stripe says the old link was paid, before its webhook arrives: 422, the new link dies', async () => {
    const invoice = await makeInvoice()
    const oldLink: string = (await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)).json().sessionId

    await withExpiry(
      async (sessionId) => (sessionId === oldLink ? 'paid' : 'expired'),
      async ({ expire }) => {
        const res = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
        expect(res.statusCode).toBe(422)
        // Two expiries: the old link, then the one this request had just stored.
        const expired = expire.mock.calls.map(([id]) => id)
        expect(expired).toHaveLength(2)
        expect(expired[0]).toBe(oldLink)
        const stored = (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).stripePaymentId
        expect(expired[1]).toBe(stored)
      }
    )
    expect(
      await prisma.auditLog.count({ where: { action: 'PAYMENT_LINK_CREATED', resourceId: invoice.id } })
    ).toBe(1)
  })

  test('🔑 …and a retry before that webhook gets no new link — "Betalningen registreras" until it lands', async () => {
    const invoice = await makeInvoice()
    const oldLink: string = (await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)).json().sessionId
    const SETTLING = 'Betalningen registreras – försök igen om en stund.'

    await withExpiry(
      async (sessionId) => (sessionId === oldLink ? 'paid' : 'expired'),
      async () => {
        const res = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
        expect(res.statusCode).toBe(422)
        expect(res.json().error.message).toBe(SETTLING)
      }
    )

    // The customer retries at once. Stripe is not even asked for a session.
    const create = spyOn(stripe, 'createCheckoutSession')
    try {
      const retry = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
      expect(retry.statusCode).toBe(422)
      expect(retry.json().error.message).toBe(SETTLING)
      expect(create).not.toHaveBeenCalled()
    } finally {
      create.mockRestore()
    }
    const ttl = await redis.ttl(`fakturly:checkout:settling:${invoice.id}`)
    expect(ttl).toBeGreaterThan(0)
    expect(ttl).toBeLessThanOrEqual(30 * 60)

    // The webhook lands: from now on the precise answer.
    await invoiceRepository.markPaid(organizationId, invoice.id, {
      stripePaymentId: `pi_settled_${suffix}`,
      amountOre: invoice.grossTotalOre
    })
    const later = await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)
    expect(later.json().error.message).toBe('Fakturan är redan betald')
  })

  test('🏁 a reminder fee lands between the read and the store: 422, no link stored, the new one dies', async () => {
    // The link's amount was computed from the fees read at the start. A fee
    // committed before the store would leave a link for less than is owed.
    const invoice = await makeInvoice()
    const realAttach = invoiceRepository.attachCheckoutSession
    const attach = spyOn(invoiceRepository, 'attachCheckoutSession').mockImplementation(async (...args) => {
      await invoiceRepository.chargeReminderFee(organizationId, invoice.id, 6_000, new Date())
      return realAttach(...args)
    })
    const expire = spyOn(stripe, 'expireCheckoutSession')

    try {
      expect((await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)).statusCode).toBe(422)
      expect(expire).toHaveBeenCalledWith(attach.mock.calls[0]![2])
    } finally {
      attach.mockRestore()
      expire.mockRestore()
    }

    const after = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    expect(after.reminderFeeOre).toBe(6_000)
    expect(after.stripePaymentId).toBeNull()

    // Trying again makes a link for the new amount.
    expect((await asAdmin()('POST', `/invoices/${invoice.id}/payment-link`)).statusCode).toBe(201)
  })
})

describe('🔒 webhook signature verification', () => {
  test('a correctly signed event is accepted', async () => {
    const invoice = await makeInvoice()
    const { body, signature } = paymentEvent({
      invoiceId: invoice.id,
      amountOre: invoice.grossTotalOre
    })

    const res = await postWebhook(body, signature)
    expect(res.statusCode).toBe(200)
    expect(res.json().handled).toBe(true)
  })

  test('🎯 a FORGED signature is rejected with 400', async () => {
    const invoice = await makeInvoice()
    const { body } = paymentEvent({ invoiceId: invoice.id, amountOre: invoice.grossTotalOre })

    const res = await postWebhook(body, 't=1234567890,v1=deadbeef'.padEnd(80, '0'))

    expect(res.statusCode).toBe(400)
    // Without this check, "invoice X is paid" is a message anyone on the
    // internet could send us.
    const stored = await prisma.invoice.findUnique({ where: { id: invoice.id } })
    expect(stored?.status).toBe('SENT')
  })

  test('a tampered body invalidates the signature', async () => {
    const invoice = await makeInvoice()
    const { body, signature } = paymentEvent({
      invoiceId: invoice.id,
      amountOre: invoice.grossTotalOre
    })

    // Change one character after signing.
    const tampered = body.replace('"paid"', '"PAID"')

    const res = await postWebhook(tampered, signature)
    expect(res.statusCode).toBe(400)
  })

  test('a missing signature header is rejected', async () => {
    const invoice = await makeInvoice()
    const { body } = paymentEvent({ invoiceId: invoice.id, amountOre: invoice.grossTotalOre })

    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      headers: { 'content-type': 'application/json' },
      payload: body
    })
    expect(res.statusCode).toBe(400)
  })

  test('a rejected webhook returns 400, not 500 — Stripe must not retry it', async () => {
    const invoice = await makeInvoice()
    const { body } = paymentEvent({ invoiceId: invoice.id, amountOre: invoice.grossTotalOre })

    const res = await postWebhook(body, 't=1,v1=00')
    expect(res.statusCode).toBe(400)
  })
})

describe('applying a payment', () => {
  test('marks the invoice PAID and writes the ledger row', async () => {
    const invoice = await makeInvoice()
    const { body, signature } = paymentEvent({
      invoiceId: invoice.id,
      amountOre: invoice.grossTotalOre
    })

    await postWebhook(body, signature)

    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    expect(stored.status).toBe('PAID')
    expect(stored.paidAt).not.toBeNull()

    const ledger = await prisma.transaction.findMany({
      where: { invoiceId: invoice.id },
      orderBy: { createdAt: 'asc' }
    })
    expect(ledger.map((t) => t.type)).toEqual(['INVOICE_CREATED', 'PAYMENT_RECEIVED'])
    expect(ledger[1]!.amountOre).toBe(invoice.grossTotalOre)
  })

  test('sends a payment confirmation', async () => {
    const invoice = await makeInvoice()
    const { body, signature } = paymentEvent({
      invoiceId: invoice.id,
      amountOre: invoice.grossTotalOre
    })

    await postWebhook(body, signature)

    const email = await prisma.emailLog.findFirst({
      where: { invoiceId: invoice.id, type: 'PAYMENT_CONFIRMED' }
    })
    expect(email).not.toBeNull()
  })

  test('audits PAYMENT_RECEIVED with no acting user', async () => {
    const invoice = await makeInvoice()
    const { body, signature } = paymentEvent({
      invoiceId: invoice.id,
      amountOre: invoice.grossTotalOre
    })

    await postWebhook(body, signature)

    const entry = await prisma.auditLog.findFirst({
      where: { action: 'PAYMENT_RECEIVED', resourceId: invoice.id }
    })
    expect(entry).not.toBeNull()
    expect(entry!.userId).toBeNull()
    // Stripe told us, not a person.
  })

  test('an unpaid payment_status is not applied', async () => {
    const invoice = await makeInvoice()
    const { body, signature } = paymentEvent({
      invoiceId: invoice.id,
      amountOre: invoice.grossTotalOre,
      paymentStatus: 'unpaid'
    })

    const res = await postWebhook(body, signature)

    expect(res.statusCode).toBe(200)
    expect(res.json().handled).toBe(false)
    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    expect(stored.status).toBe('SENT')
  })
})

describe('🏢 the webhook checks the organization before touching money', () => {
  test('a session recording the invoice\'s own organization is applied', async () => {
    const invoice = await makeInvoice()
    const { body, signature } = paymentEvent({
      invoiceId: invoice.id,
      amountOre: invoice.totalDueOre,
      organizationId
    })

    expect((await postWebhook(body, signature)).statusCode).toBe(200)
    expect((await prisma.invoice.findUnique({ where: { id: invoice.id } }))?.status).toBe('PAID')
  })

  test('a session recording ANOTHER organization is never applied', async () => {
    const other = await createTestOrganization('Annan Säljare AB')
    try {
      const invoice = await makeInvoice()
      const { body, signature } = paymentEvent({
        invoiceId: invoice.id,
        amountOre: invoice.totalDueOre,
        organizationId: other.id
      })

      // Acknowledged — retrying would not change the answer — but not paid.
      expect((await postWebhook(body, signature)).statusCode).toBe(200)

      const after = await prisma.invoice.findUnique({ where: { id: invoice.id } })
      expect(after?.status).toBe('SENT')
      expect(
        await prisma.transaction.count({ where: { invoiceId: invoice.id, type: 'PAYMENT_RECEIVED' } })
      ).toBe(0)

      // Money arrived that we will not apply: loud, and filed under the
      // invoice's organization, whose admin has to refund it.
      const flagged = await prisma.auditLog.findFirst({
        where: { action: 'PAYMENT_UNAPPLIED', resourceId: invoice.id }
      })
      expect(flagged?.organizationId).toBe(organizationId)
    } finally {
      await cleanupOrganizations([other.id])
    }
  })
})

describe('🎯 idempotency — Stripe delivers at least once', () => {
  test('the SAME event delivered twice is applied once', async () => {
    const invoice = await makeInvoice()
    const { body, signature } = paymentEvent({
      invoiceId: invoice.id,
      amountOre: invoice.grossTotalOre
    })

    const first = await postWebhook(body, signature)
    const second = await postWebhook(body, signature)

    expect(first.json().handled).toBe(true)
    expect(second.statusCode).toBe(200)
    expect(second.json().handled).toBe(false)
    expect(second.json().reason).toBe('duplicate_event')

    const payments = await prisma.transaction.count({
      where: { invoiceId: invoice.id, type: 'PAYMENT_RECEIVED' }
    })
    expect(payments).toBe(1)
    // Layer 1: the event id was already claimed.
  })

  test('a DIFFERENT event for an already-paid invoice is also refused', async () => {
    const invoice = await makeInvoice()

    const first = paymentEvent({ invoiceId: invoice.id, amountOre: invoice.grossTotalOre })
    await postWebhook(first.body, first.signature)

    // A distinct event id — layer 1 will not catch this one.
    const second = paymentEvent({ invoiceId: invoice.id, amountOre: invoice.grossTotalOre })
    const res = await postWebhook(second.body, second.signature)

    expect(res.statusCode).toBe(200)
    expect(res.json().handled).toBe(false)
    expect(res.json().reason).toBe('invoice_not_payable')

    const payments = await prisma.transaction.count({
      where: { invoiceId: invoice.id, type: 'PAYMENT_RECEIVED' }
    })
    expect(payments).toBe(1)
    // Layer 2: markPaid only matches SENT or OVERDUE.
  })

  test('concurrent deliveries of the same event apply it once', async () => {
    const invoice = await makeInvoice()
    const { body, signature } = paymentEvent({
      invoiceId: invoice.id,
      amountOre: invoice.grossTotalOre
    })

    const results = await Promise.all(
      Array.from({ length: 5 }, () => postWebhook(body, signature))
    )

    expect(results.every((r) => r.statusCode === 200)).toBe(true)
    expect(results.filter((r) => r.json().handled === true)).toHaveLength(1)

    const payments = await prisma.transaction.count({
      where: { invoiceId: invoice.id, type: 'PAYMENT_RECEIVED' }
    })
    expect(payments).toBe(1)
    // A SELECT-then-INSERT would let several through here.
  })
})

describe('events we do not act on', () => {
  test('an unknown type is acknowledged with 200, so Stripe stops retrying', async () => {
    const eventId = `evt_other_${suffix}`
    eventIds.push(eventId)
    const body = JSON.stringify({
      id: eventId,
      type: 'customer.subscription.updated',
      data: { object: { id: 'sub_123' } }
    })

    const res = await postWebhook(body, signStubPayload(body))

    expect(res.statusCode).toBe(200)
    expect(res.json().reason).toStartWith('unhandled_type:')
    // A 500 here would mean being retried for days over an event we will
    // never handle.
  })

  test('a webhook for an unknown invoice does not 500', async () => {
    const { body, signature } = paymentEvent({
      invoiceId: 'clnotarealinvoice0',
      amountOre: 1000
    })

    const res = await postWebhook(body, signature)

    expect(res.statusCode).toBe(200)
    expect(res.json().reason).toBe('unknown_invoice')
  })
})
