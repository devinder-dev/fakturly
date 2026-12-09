// seller.test.ts — the seller on invoices, PDFs and emails comes from the
// organization (ADR 56, phase 4), and an issued invoice keeps the seller it
// was issued with.
//
// Also: GET/PATCH /organization, and POST /clients/{id}/resend-invite, whose
// answer must not depend on whether the customer's login is activated.

import { describe, test, expect, beforeAll, afterAll, spyOn } from 'bun:test'
import type { FastifyInstance } from 'fastify'
import type { Job } from 'bullmq'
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
  prisma
} from '../helpers.ts'
import * as mailer from '../../src/lib/mailer.ts'
import type { EmailMessage } from '../../src/lib/mailer.ts'
import { VatRate } from '../../src/lib/money.ts'
import { renderInvoicePdf, sellerFor, termsInDays } from '../../src/services/pdf.service.tsx'
import * as invoiceRepository from '../../src/repositories/invoice.repository.ts'
import * as organizationRepository from '../../src/repositories/organization.repository.ts'
import { processEmailJob } from '../../src/jobs/workers/email.worker.ts'
import type { EmailJobData } from '../../src/jobs/queues.ts'

let app: FastifyInstance
const suffix = uniqueSuffix()
// ASCII names on purpose: the PDF's metadata (where the seller's name can be
// read without inflating the content streams) stores non-ASCII as UTF-16.
const OLD_NAME = `Gamla Namnet ${suffix} AB`
const NEW_NAME = `Nya Namnet ${suffix} AB`

let orgA: string
let orgB: string
let tokenA: string
let tokenB: string
let customerToken: string
let clientOfA: string
let clientOfB: string
const userIds: string[] = []

const asA = () => authed(app, tokenA)
const asB = () => authed(app, tokenB)

beforeAll(async () => {
  app = await buildTestApp()
  orgA = (await createTestOrganization(OLD_NAME)).id
  orgB = (await createTestOrganization(`Saljare B ${suffix} AB`)).id

  const adminA = `seller-a-${suffix}@fakturly.se`
  const adminB = `seller-b-${suffix}@fakturly.se`
  userIds.push((await createTestUser(orgA, adminA, 'ADMIN')).id)
  userIds.push((await createTestUser(orgB, adminB, 'ADMIN')).id)
  tokenA = (await loginAs(app, adminA, '198.51.100.210')).accessToken
  tokenB = (await loginAs(app, adminB, '198.51.100.211')).accessToken

  // One person who buys from both sellers: an activated login with a
  // customer record at A (createTestUser makes it) and at B.
  const customerEmail = `seller-kund-${suffix}@kund.se`
  const customer = await createTestUser(orgA, customerEmail, 'CLIENT')
  userIds.push(customer.id)
  clientOfA = (await prisma.client.findFirstOrThrow({ where: { userId: customer.id, organizationId: orgA } })).id
  clientOfB = (await asB()('POST', '/clients', { email: customerEmail, name: 'Kunden hos B' })).json().client.id
  customerToken = (await loginAs(app, customerEmail, '198.51.100.212')).accessToken
})

afterAll(async () => {
  await cleanupUsers(userIds)
  await cleanupOrganizations([orgA, orgB])
  await clearRateLimits()
})

async function draftFor(as: () => ReturnType<typeof authed>, clientId: string): Promise<string> {
  const res = await as()('POST', '/invoices', {
    clientId,
    dueDate: '2027-01-31T00:00:00.000Z',
    items: [{ description: 'Arbete', quantity: 1, unitPriceOre: 100_000, vatRate: VatRate.STANDARD }]
  })
  expect(res.statusCode).toBe(201)
  return res.json().invoice.id
}

async function sentFor(as: () => ReturnType<typeof authed>, clientId: string): Promise<string> {
  const id = await draftFor(as, clientId)
  expect((await as()('POST', `/invoices/${id}/send`)).statusCode).toBe(200)
  return id
}

/** The PDF's raw bytes, where the uncompressed metadata carries the author. */
async function pdfText(token: string, invoiceId: string): Promise<string> {
  const res = await authed(app, token)('GET', `/invoices/${invoiceId}/pdf`)
  expect(res.statusCode).toBe(200)
  return res.rawPayload.toString('latin1')
}

/** Runs body with every outgoing email captured instead of sent. */
async function capturingEmails(body: (sent: EmailMessage[]) => Promise<void>): Promise<EmailMessage[]> {
  const sent: EmailMessage[] = []
  const spy = spyOn(mailer, 'sendEmail').mockImplementation(async (message: EmailMessage) => {
    sent.push(message)
    return { messageId: `test-${sent.length}` }
  })
  try {
    await body(sent)
  } finally {
    spy.mockRestore()
  }
  return sent
}

// ─────────────────────────────────────────────────────────────
// The snapshot
// ─────────────────────────────────────────────────────────────

describe('an issued invoice carries its seller', () => {
  test('sending copies the organization onto the invoice; a draft has none', async () => {
    const draft = await draftFor(asA, clientOfA)
    const before = await prisma.invoice.findUniqueOrThrow({ where: { id: draft } })
    expect(before.sellerName).toBeNull()

    await asA()('POST', `/invoices/${draft}/send`)
    const after = await prisma.invoice.findUniqueOrThrow({ where: { id: draft } })
    const organization = await prisma.organization.findUniqueOrThrow({ where: { id: orgA } })
    expect(after.sellerName).toBe(organization.name)
    expect(after.sellerOrgNumber).toBe(organization.orgNumber)
    expect(after.sellerAddress).toBe(organization.address)
    expect(after.sellerEmail).toBe(organization.email)
    expect(after.sellerFSkatt).toBe(organization.fSkatt)
  })

  test('🗄️ the database refuses an issued invoice without a seller', async () => {
    const draft = await draftFor(asA, clientOfA)
    // Bypassing markSent, as a future careless code path would.
    // (Wrapped: a PrismaPromise is lazy, and expect().rejects wants a real one.)
    await expect(
      (async () => prisma.invoice.update({ where: { id: draft }, data: { status: 'SENT', sentAt: new Date() } }))()
    ).rejects.toThrow('Invoice_seller_snapshot_when_issued')
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: draft } })).status).toBe('DRAFT')
  })

  test('sellerFor: a draft previews the organization; an issued invoice its snapshot', async () => {
    const draft = await invoiceRepository.findInvoiceById(orgA, await draftFor(asA, clientOfA))
    const sent = await invoiceRepository.findInvoiceById(orgA, await sentFor(asA, clientOfA))
    const organization = await organizationRepository.findOrganizationById(orgA)
    const renamed = { ...organization!, name: 'Någon annan AB', address: 'Annan gata 9' }

    expect(sellerFor(draft!, renamed).name).toBe('Någon annan AB')
    expect(sellerFor(sent!, renamed).name).toBe(sent!.sellerName!)
    expect(sellerFor(sent!, renamed).address).toBe(sent!.sellerAddress!)
  })

  test('sellerFor refuses to invent a seller for an issued invoice that has none', async () => {
    const sent = await invoiceRepository.findInvoiceById(orgA, await sentFor(asA, clientOfA))
    const organization = await organizationRepository.findOrganizationById(orgA)
    expect(() => sellerFor({ ...sent!, sellerName: null }, organization!)).toThrow()
  })
})

describe('payment terms are counted on the printed dates', () => {
  test.each([
    // Issued late evening UTC is already the next day in Stockholm.
    ['2026-12-01T23:30:00Z', '2026-12-31T00:00:00Z', 29],
    ['2026-12-01T10:00:00Z', '2026-12-31T00:00:00Z', 30],
    // Summer time: 22:30 UTC is 00:30 the next day in Stockholm.
    ['2026-06-01T22:30:00Z', '2026-07-01T12:00:00Z', 29],
    ['2026-12-31T12:00:00Z', '2026-12-31T00:00:00Z', 0],
    // Due before issued: never a negative term on paper.
    ['2026-12-31T12:00:00Z', '2026-12-01T00:00:00Z', 0]
  ])('issued %s, due %s → %i days', (issued, due, days) => {
    expect(termsInDays(new Date(issued), new Date(due))).toBe(days)
  })
})

// ─────────────────────────────────────────────────────────────
// GET / PATCH /organization
// ─────────────────────────────────────────────────────────────

describe('/organization — the admin\'s own company', () => {
  test('GET answers the organization in the token, and nothing else', async () => {
    const a = await asA()('GET', '/organization')
    const b = await asB()('GET', '/organization')
    expect(a.statusCode).toBe(200)
    expect(a.json().organization.id).toBe(orgA)
    expect(b.json().organization.id).toBe(orgB)
  })

  test('a customer is turned away from both — their token names no organization', async () => {
    expect((await authed(app, customerToken)('GET', '/organization')).statusCode).toBe(403)
    expect((await authed(app, customerToken)('PATCH', '/organization', { name: 'Kapad AB' })).statusCode).toBe(403)
  })

  test('the organisationsnummer cannot be changed', async () => {
    const res = await asB()('PATCH', '/organization', { orgNumber: '556677-8899' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.details).toEqual([
      { field: 'orgNumber', message: 'Organisationsnumret kan inte ändras' }
    ])
  })

  test('a VAT number must match the STORED organisationsnummer', async () => {
    const res = await asB()('PATCH', '/organization', { vatNumber: 'SE559123456101' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.details).toEqual([
      { field: 'vatNumber', message: 'Momsregistreringsnumret matchar inte organisationsnumret' }
    ])
  })

  test.each(['name', 'address'])('the %s refuses a line break — it lands in PDFs, emails and SIE', async (field) => {
    const res = await asB()('PATCH', '/organization', { [field]: 'Rad ett\nRad två' })
    expect(res.statusCode).toBe(400)
  })

  test('an empty PATCH is refused, not answered 200 for nothing', async () => {
    expect((await asB()('PATCH', '/organization', {})).statusCode).toBe(400)
  })

  test('🔑 B\'s PATCH changes B only — an id in the body is ignored', async () => {
    const aBefore = await prisma.organization.findUniqueOrThrow({ where: { id: orgA } })

    const res = await asB()('PATCH', '/organization', {
      id: orgA,
      organizationId: orgA,
      address: 'Bgatan 2, 222 22 Malmö',
      vatNumber: null
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().organization.id).toBe(orgB)
    expect(res.json().organization.address).toBe('Bgatan 2, 222 22 Malmö')
    expect(res.json().organization.vatNumber).toBeNull()

    expect(await prisma.organization.findUniqueOrThrow({ where: { id: orgA } })).toEqual(aBefore)
  })

  test('the change is audited under the organization, against the admin', async () => {
    const row = await prisma.auditLog.findFirst({
      where: { action: 'ORGANIZATION_UPDATED', organizationId: orgB },
      orderBy: { createdAt: 'desc' }
    })
    expect(row).not.toBeNull()
    expect(row!.resource).toBe('Organization')
    expect(row!.resourceId).toBe(orgB)
    expect(row!.userId).not.toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
// The PDF before and after a rename
// ─────────────────────────────────────────────────────────────

describe('🔑 after a PATCH, a sent invoice keeps its seller; a draft shows the new one', () => {
  let sent: string
  let draft: string

  beforeAll(async () => {
    sent = await sentFor(asA, clientOfA)
    draft = await draftFor(asA, clientOfA)
    const res = await asA()('PATCH', '/organization', { name: NEW_NAME, address: 'Nygatan 3, 333 33 Lund' })
    expect(res.statusCode).toBe(200)
  })

  test('the sent invoice still prints the old name', async () => {
    const text = await pdfText(tokenA, sent)
    expect(text).toContain(OLD_NAME)
    expect(text).not.toContain(NEW_NAME)
  })

  test('the draft prints the new one', async () => {
    const text = await pdfText(tokenA, draft)
    expect(text).toContain(NEW_NAME)
    expect(text).not.toContain(OLD_NAME)
  })

  test('…and so does the draft once it is sent — frozen at the moment of sending', async () => {
    await asA()('POST', `/invoices/${draft}/send`)
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: draft } })).sellerName).toBe(NEW_NAME)
  })

  test('the customer downloading it sees the same seller as the admin', async () => {
    expect(await pdfText(customerToken, sent)).toContain(OLD_NAME)
  })

  test('a reminder for the old invoice is signed with the name ON it, replies go to today\'s address', async () => {
    const job = { data: { kind: 'payment-reminder', invoiceId: sent } } as Job<EmailJobData>
    const emails = await capturingEmails(async () => {
      await processEmailJob(job)
    })
    const organization = await prisma.organization.findUniqueOrThrow({ where: { id: orgA } })
    expect(emails).toHaveLength(1)
    expect(emails[0]!.subject).toContain(OLD_NAME)
    expect(emails[0]!.replyTo).toBe(organization.email)
  })

  test('a credit note issued now carries the seller as it is now', async () => {
    const res = await asA()('POST', `/invoices/${sent}/credit-note`)
    expect(res.statusCode).toBe(201)
    const creditNote = await prisma.invoice.findUniqueOrThrow({ where: { id: res.json().creditNote.id } })
    expect(creditNote.sellerName).toBe(NEW_NAME)
    // The invoice it cancels is unchanged.
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: sent } })).sellerName).toBe(OLD_NAME)
  })

  test('a customer of two sellers gets each seller on its own invoice', async () => {
    const ofB = await sentFor(asB, clientOfB)
    const text = await pdfText(customerToken, ofB)
    expect(text).toContain(`Saljare B ${suffix} AB`)
    expect(text).not.toContain(NEW_NAME)
  })

  test('the full render does not need the caller: B\'s invoice renders as B', async () => {
    const ofB = await invoiceRepository.findInvoiceById(orgB, await sentFor(asB, clientOfB))
    const pdf = await renderInvoicePdf(ofB!)
    expect(pdf.bytes.toString('latin1')).toContain(`Saljare B ${suffix} AB`)
  })
})

// ─────────────────────────────────────────────────────────────
// Emails
// ─────────────────────────────────────────────────────────────

describe('emails speak for the seller', () => {
  test('the invoice email names the seller and replies go to the seller', async () => {
    const draft = await draftFor(asB, clientOfB)
    const emails = await capturingEmails(async () => {
      expect((await asB()('POST', `/invoices/${draft}/send`)).statusCode).toBe(200)
    })
    const organization = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })

    expect(emails).toHaveLength(1)
    expect(emails[0]!.subject).toContain(organization.name)
    expect(emails[0]!.subject).not.toContain('Fakturly')
    expect(emails[0]!.replyTo).toBe(organization.email)
    expect(emails[0]!.text).toContain(organization.name)
  })

  test('the reminder job — cross-tenant — signs each invoice with its own seller', async () => {
    const ofB = await sentFor(asB, clientOfB)
    const organization = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })
    const job = { data: { kind: 'payment-reminder', invoiceId: ofB } } as Job<EmailJobData>

    const emails = await capturingEmails(async () => {
      await processEmailJob(job)
    })
    expect(emails).toHaveLength(1)
    expect(emails[0]!.subject).toContain(organization.name)
    expect(emails[0]!.replyTo).toBe(organization.email)
  })

  test('the invite names who invited them', async () => {
    const organization = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })
    const emails = await capturingEmails(async () => {
      const res = await asB()('POST', '/clients', { email: `ny-${suffix}@kund.se`, name: 'Ny Kund' })
      expect(res.statusCode).toBe(201)
      userIds.push(await clientUserId(res.json().client.id))
    })
    expect(emails).toHaveLength(1)
    expect(emails[0]!.subject).toContain(`${organization.name} har bjudit in dig`)
    expect(emails[0]!.replyTo).toBe(organization.email)
  })
})

// ─────────────────────────────────────────────────────────────
// Resending an invite
// ─────────────────────────────────────────────────────────────

describe('POST /clients/{id}/resend-invite — one answer for every login', () => {
  let pendingClient: string
  let pendingUser: string
  const activatedEmail = `aktiv-${suffix}@kund.se`
  let activatedClient: string
  let activatedUser: string

  beforeAll(async () => {
    const pending = await asB()('POST', '/clients', { email: `vantar-${suffix}@kund.se`, name: 'Väntande' })
    pendingClient = pending.json().client.id
    pendingUser = await clientUserId(pendingClient)
    userIds.push(pendingUser)

    activatedUser = (await createTestUser(orgA, activatedEmail, 'CLIENT')).id
    userIds.push(activatedUser)
    activatedClient = (await asB()('POST', '/clients', { email: activatedEmail, name: 'Aktiv' })).json().client.id
    await clearRateLimits()
  })

  const unusedInvites = (userId: string) =>
    prisma.passwordToken.findMany({ where: { userId, usedAt: null }, select: { id: true } })

  test('a pending login gets a fresh invite; the earlier link stops working', async () => {
    const before = await unusedInvites(pendingUser)
    expect(before).toHaveLength(1)

    const emails = await capturingEmails(async () => {
      const res = await asB()('POST', `/clients/${pendingClient}/resend-invite`)
      expect(res.statusCode).toBe(202)
    })
    const after = await unusedInvites(pendingUser)
    expect(after).toHaveLength(1)
    expect(after[0]!.id).not.toBe(before[0]!.id)
    expect(emails).toHaveLength(1)
    expect(emails[0]!.text).toContain('/set-password#token=')
  })

  test('an activated login gets "log in as usual" — no link, no token, password unchanged', async () => {
    const passwordBefore = (await prisma.user.findUniqueOrThrow({ where: { id: activatedUser } })).password
    const tokensBefore = await prisma.passwordToken.count({ where: { userId: activatedUser } })

    const emails = await capturingEmails(async () => {
      const res = await asB()('POST', `/clients/${activatedClient}/resend-invite`)
      expect(res.statusCode).toBe(202)
    })
    expect(emails).toHaveLength(1)
    expect(emails[0]!.text).not.toContain('token=')
    expect(await prisma.passwordToken.count({ where: { userId: activatedUser } })).toBe(tokensBefore)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: activatedUser } })).password).toBe(passwordBefore)
  })

  test('🔑 the two answers are identical — the seller cannot tell which it was', async () => {
    await clearRateLimits()
    const pending = await asB()('POST', `/clients/${pendingClient}/resend-invite`)
    const activated = await asB()('POST', `/clients/${activatedClient}/resend-invite`)
    expect(pending.statusCode).toBe(activated.statusCode)
    expect(pending.json()).toEqual(activated.json())
  })

  test('…and so are the audit rows: INVITE_SENT, under no organization, for both', async () => {
    for (const userId of [pendingUser, activatedUser]) {
      const rows = await prisma.auditLog.findMany({ where: { action: 'INVITE_SENT', resourceId: userId } })
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every((row) => row.organizationId === null)).toBe(true)
    }
  })

  test('at most 3 per customer per hour, counted per customer record', async () => {
    await clearRateLimits()
    for (let i = 0; i < 3; i++) {
      expect((await asB()('POST', `/clients/${activatedClient}/resend-invite`)).statusCode).toBe(202)
    }
    const fourth = await asB()('POST', `/clients/${activatedClient}/resend-invite`)
    expect(fourth.statusCode).toBe(429)
    // Another customer of the same seller is not held up by it.
    expect((await asB()('POST', `/clients/${pendingClient}/resend-invite`)).statusCode).toBe(202)
  })

  test('🔑 another seller cannot spend this customer\'s resends', async () => {
    await clearRateLimits()
    for (let i = 0; i < 5; i++) {
      expect((await asA()('POST', `/clients/${pendingClient}/resend-invite`)).statusCode).toBe(404)
    }
    expect((await asB()('POST', `/clients/${pendingClient}/resend-invite`)).statusCode).toBe(202)
  })

  test('a customer cannot call it', async () => {
    expect((await authed(app, customerToken)('POST', `/clients/${clientOfA}/resend-invite`)).statusCode).toBe(403)
  })
})
