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
import { redis } from '../../src/lib/redis.ts'
import * as mailer from '../../src/lib/mailer.ts'
import type { EmailMessage } from '../../src/lib/mailer.ts'
import { VatRate } from '../../src/lib/money.ts'
import { renderInvoicePdf, sellerFor, termsInDays } from '../../src/services/pdf.service.tsx'
import * as invoiceRepository from '../../src/repositories/invoice.repository.ts'
import * as organizationRepository from '../../src/repositories/organization.repository.ts'
import * as clientRepository from '../../src/repositories/client.repository.ts'
import { renameOrganization } from '../../src/services/organization.service.ts'
import { env } from '../../src/lib/env.ts'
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
      (async () =>
        prisma.invoice.update({
          where: { id: draft },
          // A buyer, so the seller's CHECK is the one that refuses.
          data: { status: 'SENT', sentAt: new Date(), buyerName: 'Köpare AB', buyerEmail: 'kop@example.se' }
        }))()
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
    expect((await authed(app, customerToken)('PATCH', '/organization', { address: 'Kapad 1' })).statusCode).toBe(403)
  })

  test('the organisationsnummer cannot be changed', async () => {
    const res = await asB()('PATCH', '/organization', { orgNumber: '556677-8899' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.details).toEqual([
      { field: 'orgNumber', message: 'Organisationsnumret kan inte ändras' }
    ])
  })

  test('🔑 the name cannot be changed by an admin — it is the operator\'s (owner, round 7)', async () => {
    const before = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })
    const res = await asB()('PATCH', '/organization', { name: 'Skatteverket', address: 'Annan 1, 111 11 Stockholm' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.details).toEqual([
      { field: 'name', message: 'Företagets namn ändras av Fakturly — kontakta oss om det ska ändras' }
    ])
    // Nothing of the request happened — not even the address beside it.
    expect(await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })).toEqual(before)
  })

  test('an unknown field is a 400, never a 200 for a change that did not happen', async () => {
    const res = await asB()('PATCH', '/organization', { bankgirot: '5050-1055' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.details[0].message).toContain('Okänt fält')
  })

  test('a bankgiro with a wrong check digit is refused — customers would pay a stranger', async () => {
    const res = await asB()('PATCH', '/organization', { bankgiro: '5050-1056' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.details).toEqual([
      { field: 'bankgiro', message: 'Ogiltigt bankgironummer — kontrollsiffran stämmer inte' }
    ])
  })

  test('🎭 the public demo\'s company cannot be changed by a visitor', async () => {
    const demo = env as { DEMO_MODE: boolean }
    demo.DEMO_MODE = true
    try {
      const res = await asB()('PATCH', '/organization', { bankgiro: '5050-1055' })
      expect(res.statusCode).toBe(403)
      expect(res.json().error.message).toBe('Företagsuppgifterna kan inte ändras i demon')
    } finally {
      demo.DEMO_MODE = false
    }
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })).bankgiro).toBeNull()
  })

  test('a VAT number must match the STORED organisationsnummer', async () => {
    const res = await asB()('PATCH', '/organization', { vatNumber: 'SE559123456101' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.details).toEqual([
      { field: 'vatNumber', message: 'Momsregistreringsnumret matchar inte organisationsnumret' }
    ])
  })

  test('the address refuses a line break — it lands in PDFs, emails and SIE', async () => {
    const res = await asB()('PATCH', '/organization', { address: 'Rad ett\nRad två' })
    expect(res.statusCode).toBe(400)
  })

  const UNREADABLE = [
    ['a right-to-left override', '\u202E'],
    ['a zero-width space', '\u200B'],
    ['a line separator', '\u2028'],
    ['the Hangul choseong filler', '\u115F'],
    ['the Hangul jungseong filler', '\u1160'],
    ['the Hangul filler', '\u3164'],
    ['the halfwidth Hangul filler', '\uFFA0'],
    ['the blank Braille pattern', '\u2800'],
    // Found by the round-7 security audit: each printed as nothing and got
    // through a hand-kept list. Now the Default_Ignorable_Code_Point
    // property (validators/text.ts).
    ['the combining grapheme joiner', '\u034F'],
    ['a Khmer inherent vowel', '\u17B4'],
    ['the other Khmer inherent vowel', '\u17B5'],
    ['a Mongolian variation selector', '\u180B'],
    ['variation selector 16', '\uFE0F'],
    ['a supplementary variation selector', '\u{E0100}']
  ] as const

  test.each(UNREADABLE)('the address refuses %s — it would read as something it is not', async (_what, character) => {
    const res = await asB()('PATCH', '/organization', { address: `Storgatan${character} 1, 111 22 Stockholm` })
    expect(res.statusCode).toBe(400)
  })

  test.each(UNREADABLE)('…and so does the operator\'s rename, for %s', async (_what, character) => {
    const { orgNumber } = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })
    await expect(renameOrganization(orgNumber, `Saljare${character} B AB`)).rejects.toThrow()
  })

  test('an empty PATCH is refused, not answered 200 for nothing', async () => {
    expect((await asB()('PATCH', '/organization', {})).statusCode).toBe(400)
  })

  test('🔑 an id in the body is refused, not obeyed — and neither company changes', async () => {
    const aBefore = await prisma.organization.findUniqueOrThrow({ where: { id: orgA } })
    const bBefore = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })

    const res = await asB()('PATCH', '/organization', { id: orgA, organizationId: orgA, address: 'Bgatan 2, 222 22 Malmö' })
    expect(res.statusCode).toBe(400)
    expect(await prisma.organization.findUniqueOrThrow({ where: { id: orgA } })).toEqual(aBefore)
    expect(await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })).toEqual(bBefore)
  })

  test('🔑 B\'s PATCH changes B only', async () => {
    const aBefore = await prisma.organization.findUniqueOrThrow({ where: { id: orgA } })

    const res = await asB()('PATCH', '/organization', { address: 'Bgatan 2, 222 22 Malmö', vatNumber: null })
    expect(res.statusCode).toBe(200)
    expect(res.json().organization.id).toBe(orgB)
    expect(res.json().organization.address).toBe('Bgatan 2, 222 22 Malmö')
    expect(res.json().organization.vatNumber).toBeNull()

    expect(await prisma.organization.findUniqueOrThrow({ where: { id: orgA } })).toEqual(aBefore)
  })

  test('the change is audited under the organization, against the admin — with what changed', async () => {
    const row = await prisma.auditLog.findFirst({
      where: { action: 'ORGANIZATION_UPDATED', organizationId: orgB },
      orderBy: { createdAt: 'desc' }
    })
    expect(row).not.toBeNull()
    expect(row!.resource).toBe('Organization')
    expect(row!.resourceId).toBe(orgB)
    expect(row!.userId).not.toBeNull()
    // vatNumber was sent too, but null → null is no change, and is not listed.
    expect(row!.details).toEqual({
      changed: { address: { from: 'Testgatan 1, 111 11 Stockholm', to: 'Bgatan 2, 222 22 Malmö' } }
    })
  })

  test('an address change notifies nobody; a bankgiro or email change notifies the OLD address and every admin', async () => {
    const quiet = await capturingEmails(async () => {
      expect((await asB()('PATCH', '/organization', { address: 'Bgatan 4, 222 22 Malmö' })).statusCode).toBe(200)
    })
    expect(quiet).toHaveLength(0)

    const before = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })
    const newEmail = `ny-${suffix}@b.example.se`
    const loud = await capturingEmails(async () => {
      const res = await asB()('PATCH', '/organization', { bankgiro: '5050-1055', email: newEmail })
      expect(res.statusCode).toBe(200)
    })
    expect(loud.map((email) => email.to).sort()).toEqual([before.email, `seller-b-${suffix}@fakturly.se`].sort())

    // The admin: the change in full.
    const toAdmin = loud.find((email) => email.to === `seller-b-${suffix}@fakturly.se`)!
    expect(toAdmin.subject).toContain(before.name)
    expect(toAdmin.text).toContain('Bankgiro: (inget) → 5050-1055')
    expect(toAdmin.text).toContain(`E-post: ${before.email} → ${newEmail}`)

    // 🔑 The previous address: no word an admin typed (round 7) — the org
    // number, the names of the fields, and what to do. Not the company
    // name, not the new values.
    const toPrevious = loud.find((email) => email.to === before.email)!
    expect(toPrevious.subject).toContain(before.orgNumber)
    expect(toPrevious.text).toContain(before.orgNumber)
    expect(toPrevious.text).toContain('- Bankgiro')
    expect(toPrevious.text).toContain('- E-post')
    for (const typed of [before.name, '5050-1055', newEmail, 'Bgatan']) {
      expect(toPrevious.subject + toPrevious.text).not.toContain(typed)
    }

    const row = await prisma.auditLog.findFirst({
      where: { action: 'ORGANIZATION_UPDATED', organizationId: orgB },
      orderBy: { createdAt: 'desc' }
    })
    expect(row!.details).toEqual({
      changed: {
        email: { from: before.email, to: `ny-${suffix}@b.example.se` },
        bankgiro: { from: null, to: '5050-1055' }
      }
    })
  })

  test('🔑 a bankgiro change ALONE notifies — it is the change that redirects payments', async () => {
    const before = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })
    const emails = await capturingEmails(async () => {
      expect((await asB()('PATCH', '/organization', { bankgiro: '123-4566' })).statusCode).toBe(200)
    })
    expect(emails.map((email) => email.to)).toContain(before.email)
    const toAdmin = emails.find((email) => email.to === `seller-b-${suffix}@fakturly.se`)!
    expect(toAdmin.text).toContain('Bankgiro: 5050-1055 → 123-4566')
  })

  test('the admin sees what changed in their own audit view', async () => {
    const res = await asB()('GET', '/audit-log?action=ORGANIZATION_UPDATED')
    expect(res.statusCode).toBe(200)
    expect(res.json().entries[0].details.changed.bankgiro).toEqual({ from: '5050-1055', to: '123-4566' })
  })

  test('🔑 at most 5 notices a day to the previous address: the 6th change is saved, audited and still told to the admins', async () => {
    const day = new Date().toISOString().slice(0, 10)
    await redis.set(`fakturly:org:change-notices:${orgB}:${day}`, '5', 'EX', 60)
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const emails = await capturingEmails(async () => {
        expect((await asB()('PATCH', '/organization', { bankgiro: '540-2961' })).statusCode).toBe(200)
      })
      // The admin is told — a budget must never hide a bankgiro change from
      // the people it can cost; only the previous address goes unmailed.
      expect(emails.map((email) => email.to)).toEqual([`seller-b-${suffix}@fakturly.se`])
      expect(emails[0]!.text).toContain('Bankgiro: 123-4566 → 540-2961')
      expect(logged.mock.calls.some(([message]) => String(message).includes('previous address not notified'))).toBe(true)
    } finally {
      logged.mockRestore()
      await clearRateLimits()
    }
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })).bankgiro).toBe('540-2961')
    const row = await prisma.auditLog.findFirst({
      where: { action: 'ORGANIZATION_UPDATED', organizationId: orgB },
      orderBy: { createdAt: 'desc' }
    })
    expect(row!.details).toEqual({ changed: { bankgiro: { from: '123-4566', to: '540-2961' } } })
  })

  test('a mail failure after the change does not turn the saved change into an error', async () => {
    const failing = spyOn(mailer, 'sendEmail').mockImplementation(async () => {
      throw new Error('mail server down')
    })
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await asB()('PATCH', '/organization', { bankgiro: '5050-1055' })).statusCode).toBe(200)
      // The email layer logs its own failures and never throws; nothing
      // escapes as an error, and the change stands.
      expect(logged.mock.calls.length).toBeGreaterThan(0)
    } finally {
      failing.mockRestore()
      logged.mockRestore()
    }
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })).bankgiro).toBe('5050-1055')
  })

  test('a Redis failure on the budget still tells the admins, and fails only the previous-address notice', async () => {
    const budget = spyOn(redis, 'eval').mockRejectedValue(new Error('redis down'))
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const emails = await capturingEmails(async () => {
        expect((await asB()('PATCH', '/organization', { bankgiro: '540-2961' })).statusCode).toBe(200)
      })
      expect(emails.map((email) => email.to)).toEqual([`seller-b-${suffix}@fakturly.se`])
      expect(logged.mock.calls.some(([message]) => String(message).includes('previous address failed'))).toBe(true)
    } finally {
      budget.mockRestore()
      logged.mockRestore()
    }
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })).bankgiro).toBe('540-2961')
  })

  test('🔑 one admin\'s failed notice silences no one else: every other admin and the previous address are still told (round 8)', async () => {
    const secondAdmin = `seller-b2-${suffix}@fakturly.se`
    userIds.push((await createTestUser(orgB, secondAdmin, 'ADMIN')).id)
    const before = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })
    const firstAdmin = `seller-b-${suffix}@fakturly.se`

    const delivered: string[] = []
    const mail = spyOn(mailer, 'sendEmail').mockImplementation(async (message: EmailMessage) => {
      if (message.to === firstAdmin) throw new Error('mailbox unavailable')
      delivered.push(message.to)
      return { messageId: `test-${delivered.length}` }
    })
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await asB()('PATCH', '/organization', { bankgiro: '5050-1055' })).statusCode).toBe(200)
      // Whichever order the admins come in, the failure to the first stops nothing.
      expect(delivered.sort()).toEqual([before.email, secondAdmin].sort())
      expect(logged.mock.calls.some(([message]) => String(message).includes('change notice to an admin failed'))).toBe(true)
    } finally {
      mail.mockRestore()
      logged.mockRestore()
      await clearRateLimits()
    }
  })

  test('🏁 five changes at once: each "from" is what that change replaced — the read is under the row lock', async () => {
    const start = (await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })).paymentTermsDays
    const results = await Promise.all(
      [11, 12, 13, 14, 15].map((days) => organizationRepository.updateOrganization(orgB, { paymentTermsDays: days }))
    )
    // A chain: every "before" is a distinct value, the start or another change's "after".
    const befores = results.map((result) => result.before.paymentTermsDays)
    expect(new Set(befores).size).toBe(5)
    const afters = new Set(results.map((result) => result.after.paymentTermsDays))
    expect(befores.every((value) => value === start || afters.has(value))).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────
// The PDF before and after a rename
// ─────────────────────────────────────────────────────────────

describe('🔑 after a rename, a sent invoice keeps its seller; a draft shows the new one', () => {
  let sent: string
  let draft: string

  beforeAll(async () => {
    sent = await sentFor(asA, clientOfA)
    draft = await draftFor(asA, clientOfA)
    // The name by the operator's command; the address by the admin.
    const { orgNumber } = await prisma.organization.findUniqueOrThrow({ where: { id: orgA } })
    expect((await renameOrganization(orgNumber, NEW_NAME)).name).toBe(NEW_NAME)
    expect((await asA()('PATCH', '/organization', { address: 'Nygatan 3, 333 33 Lund' })).statusCode).toBe(200)
  })

  test('the rename is audited as ORGANIZATION_CHANGED, from → to, by no user — and A\'s admin sees it', async () => {
    const row = await prisma.auditLog.findFirst({ where: { action: 'ORGANIZATION_CHANGED', organizationId: orgA } })
    expect(row).not.toBeNull()
    expect(row!.userId).toBeNull()
    expect(row!.resourceId).toBe(orgA)
    expect(row!.details).toEqual({ by: 'operator', changed: { name: { from: OLD_NAME, to: NEW_NAME } } })

    const view = await asA()('GET', '/audit-log?action=ORGANIZATION_CHANGED')
    expect(view.json().entries).toHaveLength(1)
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

  test('🗄️ the database refuses to change the seller of an issued invoice', async () => {
    await expect(
      (async () => prisma.invoice.update({ where: { id: sent }, data: { sellerName: NEW_NAME } }))()
    ).rejects.toThrow('cannot change')
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: sent } })).sellerName).toBe(OLD_NAME)
  })

  test('🗄️ …nor turn it back into a draft — the way around the freeze', async () => {
    await expect(
      (async () => prisma.invoice.update({ where: { id: sent }, data: { status: 'DRAFT' } }))()
    ).rejects.toThrow('cannot become a draft again')
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: sent } })).status).toBe('SENT')
  })

  test('the portal names the seller as the invoice does, not as the company is called today', async () => {
    const res = await authed(app, customerToken)('GET', `/invoices/${sent}`)
    expect(res.json().invoice.seller).toEqual({ id: orgA, name: OLD_NAME })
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
    // 🔑 No Reply-To on the one email that carries a password link: a reply
    // quoting it would hand the link to the seller (audit H1). The seller's
    // contact is in the text instead.
    expect(emails[0]!.replyTo).toBeUndefined()
    expect(emails[0]!.text).toContain('/set-password#token=')
    expect(emails[0]!.text).toContain(organization.email)
    expect(emails[0]!.text).toContain(`org.nr ${organization.orgNumber}`)
  })

  test('every invoice email is signed with the organisationsnummer beside the name', async () => {
    const draft = await draftFor(asB, clientOfB)
    const organization = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })
    const emails = await capturingEmails(async () => {
      await asB()('POST', `/invoices/${draft}/send`)
    })
    expect(emails[0]!.text).toContain(`Org.nr ${organization.orgNumber}`)
  })

  test('🔑 a seller can make us send at most 200 customer emails a day — over it, nothing is created', async () => {
    const day = new Date().toISOString().slice(0, 10)
    await redis.set(`fakturly:org:customer-emails:${orgB}:${day}`, '200', 'EX', 60)
    const email = `over-${suffix}@kund.se`

    const added = await asB()('POST', '/clients', { email, name: 'För många' })
    expect(added.statusCode).toBe(429)
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull()
    expect((await asB()('POST', `/clients/${clientOfB}/resend-invite`)).statusCode).toBe(429)
    // Another seller's day is its own.
    expect((await asA()('POST', `/clients/${clientOfA}/resend-invite`)).statusCode).toBe(202)
    await clearRateLimits()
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

  test('the audit says what went out: INVITE_SENT only with a link, LOGIN_REMINDER_SENT without — both under no organization', async () => {
    const actions = async (userId: string) =>
      prisma.auditLog.findMany({
        where: { resourceId: userId, action: { in: ['INVITE_SENT', 'LOGIN_REMINDER_SENT'] } },
        select: { action: true, organizationId: true }
      })

    const pending = await actions(pendingUser)
    expect(pending.length).toBeGreaterThan(0)
    expect(pending.every((row) => row.action === 'INVITE_SENT' && row.organizationId === null)).toBe(true)

    // Added by B as an existing login: one row then, and one per resend.
    const activated = await actions(activatedUser)
    expect(activated.length).toBeGreaterThan(0)
    expect(activated.every((row) => row.action === 'LOGIN_REMINDER_SENT' && row.organizationId === null)).toBe(true)
  })

  test('adding an existing login is recorded too — LOGIN_REMINDER_SENT, under no organization', async () => {
    const email = `aktiv-igen-${suffix}@kund.se`
    const userId = (await createTestUser(orgA, email, 'CLIENT')).id
    userIds.push(userId)
    expect((await asB()('POST', '/clients', { email, name: 'Aktiv igen' })).statusCode).toBe(201)

    const rows = await prisma.auditLog.findMany({
      where: { resourceId: userId, action: { in: ['INVITE_SENT', 'LOGIN_REMINDER_SENT'] } },
      select: { action: true, organizationId: true }
    })
    expect(rows).toEqual([{ action: 'LOGIN_REMINDER_SENT', organizationId: null }])
    await clearRateLimits()
  })

  test('at most 3 per customer per hour, counted per customer record', async () => {
    await clearRateLimits()
    for (let i = 0; i < 3; i++) {
      expect((await asB()('POST', `/clients/${activatedClient}/resend-invite`)).statusCode).toBe(202)
    }
    const fourth = await asB()('POST', `/clients/${activatedClient}/resend-invite`)
    expect(fourth.statusCode).toBe(429)
    // The window's real remaining time, and a refused try does not extend it.
    const retryAfter = Number(fourth.headers['retry-after'])
    expect(retryAfter).toBeGreaterThan(0)
    expect(retryAfter).toBeLessThanOrEqual(3600)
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

// ─────────────────────────────────────────────────────────────
// "Inbjudan ej accepterad" — per customer record (phase 5)
// ─────────────────────────────────────────────────────────────

describe('🔑 "inbjudan ej accepterad" is decided per customer record, never from the login', () => {
  const flagSeenBy = async (as: () => ReturnType<typeof authed>, clientId: string) => {
    const res = await as()('GET', `/clients/${clientId}`)
    expect(res.statusCode).toBe(200)
    return res.json().client.inviteAccepted
  }
  const firstSignInAt = async (clientId: string) =>
    (await prisma.client.findUniqueOrThrow({ where: { id: clientId } })).firstSignInAt

  test('a new customer is not accepted yet — in the list and on its own; the 201 carries no flag', async () => {
    const email = `ny-inbjuden-${suffix}@kund.se`
    const created = await asB()('POST', '/clients', { email, name: 'Ny kund' })
    expect(created.statusCode).toBe(201)
    expect(created.json().client).not.toHaveProperty('inviteAccepted')
    const id: string = created.json().client.id
    userIds.push((await prisma.client.findUniqueOrThrow({ where: { id } })).userId)

    const list = await asB()('GET', '/clients?limit=100')
    expect(list.json().clients.find((client: { id: string }) => client.id === id).inviteAccepted).toBe(false)
    expect(await flagSeenBy(asB, id)).toBe(false)
    await clearRateLimits()
  })

  test('🔑 seller B adding ANOTHER seller\'s active customer sees "not accepted" — B learns nothing about A', async () => {
    const email = `aktiv-hos-a-${suffix}@kund.se`
    const person = await createTestUser(orgA, email, 'CLIENT')
    userIds.push(person.id)
    const atA = (await prisma.client.findFirstOrThrow({ where: { userId: person.id, organizationId: orgA } })).id
    await loginAs(app, email, '198.51.100.220') // signed in: A's record is accepted
    expect(await flagSeenBy(asA, atA)).toBe(true)
    const acceptedAtA = await firstSignInAt(atA)

    // B adds the same address. Its record is new, so: not accepted — exactly
    // what B would see for an address nobody had ever used.
    const atB: string = (await asB()('POST', '/clients', { email, name: 'Samma person' })).json().client.id
    expect(await flagSeenBy(asB, atB)).toBe(false)

    // The person signs in again: now it is accepted at B too. A's date stays
    // the first sign-in after A added them — it never moves.
    await loginAs(app, email, '198.51.100.221')
    expect(await flagSeenBy(asB, atB)).toBe(true)
    expect(await firstSignInAt(atA)).toEqual(acceptedAtA)
    await clearRateLimits()
  })

  test('the customer\'s own view, and GET /clients/me, carry no flag — it is the seller\'s note', async () => {
    const own = await authed(app, customerToken)('GET', `/clients/${clientOfA}`)
    expect(own.statusCode).toBe(200)
    expect(own.json().client).not.toHaveProperty('inviteAccepted')
    const mine = await authed(app, customerToken)('GET', '/clients/me')
    expect(mine.json().clients.every((client: object) => !('inviteAccepted' in client))).toBe(true)
  })

  test('a failure to mark the records never fails the sign-in', async () => {
    const email = `markering-fel-${suffix}@kund.se`
    const person = await createTestUser(orgA, email, 'CLIENT')
    userIds.push(person.id)
    const mark = spyOn(clientRepository, 'markSignedIn').mockRejectedValue(new Error('connection reset'))
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { accessToken } = await loginAs(app, email, '198.51.100.222')
      expect(accessToken).toBeTruthy()
      expect(logged.mock.calls.some(([message]) => String(message).includes('could not mark customer records'))).toBe(true)
    } finally {
      mark.mockRestore()
      logged.mockRestore()
      await clearRateLimits()
    }
  })
})

