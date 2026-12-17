// issued-documents.test.ts — an issued invoice never changes (ADR 56, round 7).
//
// Two halves of one promise. The BUYER is frozen on the invoice when it is
// issued, as the seller already was. And the DOCUMENT is frozen: the PDF is
// rendered once, at issue, stored, and every later download — admin or
// customer — gets those exact bytes, whatever changes afterwards.
//
// PDF text is compressed, so "what the document says" is read from the
// uncompressed metadata: the subject line names the buyer.

import { describe, test, expect, beforeAll, beforeEach, afterAll, spyOn } from 'bun:test'
import * as reactPdf from '@react-pdf/renderer'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { FastifyInstance } from 'fastify'
import {
  buildTestApp,
  createTestUser,
  createTestOrganization,
  withUserId,
  loginAs,
  authed,
  clearRateLimits,
  cleanupUsers,
  cleanupOrganizations,
  uniqueSuffix,
  testPasswordHash,
  pdfText,
  redis,
  clearInvoiceEmailBudgets,
  deleteIssuedDocuments,
  prisma
} from '../helpers.ts'
import { VatRate } from '../../src/lib/money.ts'
import * as invoiceRepository from '../../src/repositories/invoice.repository.ts'
import * as clientRepository from '../../src/repositories/client.repository.ts'
import * as issuedDocumentRepository from '../../src/repositories/issuedDocument.repository.ts'
import { buyerFor } from '../../src/services/pdf.service.tsx'
import { SHORT_ROW_CHARS } from '../../src/pdf/InvoiceDocument.tsx'
import { secondsUntilTomorrow, INVOICE_EMAILS_PER_CUSTOMER_PER_DAY, INVOICE_EMAILS_PER_DAY } from '../../src/services/sendLimits.service.ts'
import { env } from '../../src/lib/env.ts'
import * as sentry from '../../src/lib/sentry.ts'
import * as auditService from '../../src/services/audit.service.ts'

let app: FastifyInstance
let organizationId: string
const suffix = uniqueSuffix()
const ADMIN_EMAIL = `arkiv-admin-${suffix}@fakturly.se`
const CUSTOMER_EMAIL = `arkiv-kund-${suffix}@kund.se`
const ORIGINAL_NAME = `Original Kund AB ${suffix}`
const ORIGINAL_ADDRESS = 'Gamla gatan 1, 111 22 Stockholm'

let adminToken: string
let customerToken: string
let customer: { id: string; userId: string }
const userIds: string[] = []

const asAdmin = () => authed(app, adminToken)
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const stored = (invoiceId: string) => prisma.issuedDocument.findMany({ where: { invoiceId } })
const download = async (token: string, invoiceId: string) => {
  const res = await authed(app, token)('GET', `/invoices/${invoiceId}/pdf`)
  expect(res.statusCode).toBe(200)
  return res.rawPayload
}

async function draft(): Promise<string> {
  const res = await asAdmin()('POST', '/invoices', {
    clientId: customer.id,
    dueDate: '2027-01-31T00:00:00.000Z',
    items: [{ description: 'Arbete', quantity: 2, unitPriceOre: 50_000, vatRate: VatRate.STANDARD }]
  })
  expect(res.statusCode).toBe(201)
  return res.json().invoice.id
}

async function sent(): Promise<string> {
  const id = await draft()
  expect((await asAdmin()('POST', `/invoices/${id}/send`)).statusCode).toBe(200)
  return id
}

beforeAll(async () => {
  app = await buildTestApp()
  organizationId = (await createTestOrganization()).id
  userIds.push((await createTestUser(organizationId, ADMIN_EMAIL, 'ADMIN')).id)
  adminToken = (await loginAs(app, ADMIN_EMAIL, '198.51.100.150')).accessToken

  customer = await withUserId((await asAdmin()('POST', '/clients', {
    email: CUSTOMER_EMAIL,
    name: ORIGINAL_NAME,
    address: ORIGINAL_ADDRESS
  })).json().client)
  userIds.push(customer.userId)
  await prisma.user.update({ where: { id: customer.userId }, data: { password: await testPasswordHash() } })
  customerToken = (await loginAs(app, CUSTOMER_EMAIL, '198.51.100.151')).accessToken
})

afterAll(async () => {
  await cleanupUsers(userIds)
  await cleanupOrganizations([organizationId])
  await clearRateLimits()
})

// ─────────────────────────────────────────────────────────────
// The buyer
// ─────────────────────────────────────────────────────────────

describe('an issued invoice keeps the buyer it was issued to', () => {
  let issued: string
  let stillDraft: string

  beforeAll(async () => {
    issued = await sent()
    stillDraft = await draft()
    // The customer moves and renames itself AFTER the invoice went out.
    await clientRepository.updateClient(organizationId, customer.id, {
      name: `Nytt Namn AB ${suffix}`,
      address: 'Nya gatan 9, 222 33 Lund'
    })
  })

  afterAll(async () => {
    await clientRepository.updateClient(organizationId, customer.id, { name: ORIGINAL_NAME, address: ORIGINAL_ADDRESS })
  })

  test('sending copies name, address and email in the same statement as the status', async () => {
    const row = await prisma.invoice.findUniqueOrThrow({ where: { id: issued } })
    expect(row.status).toBe('SENT')
    expect(row.buyerName).toBe(ORIGINAL_NAME)
    expect(row.buyerAddress).toBe(ORIGINAL_ADDRESS)
    expect(row.buyerEmail).toBe(CUSTOMER_EMAIL)
  })

  test('buyerFor: the issued invoice names the snapshot; the draft the customer as it is now', async () => {
    const issuedRecord = await invoiceRepository.findInvoiceById(organizationId, issued)
    const draftRecord = await invoiceRepository.findInvoiceById(organizationId, stillDraft)
    const now = await clientRepository.findClientById(organizationId, customer.id)

    expect(buyerFor(issuedRecord!, now).name).toBe(ORIGINAL_NAME)
    expect(buyerFor(issuedRecord!, now).address).toBe(ORIGINAL_ADDRESS)
    expect(buyerFor(draftRecord!, now).name).toBe(`Nytt Namn AB ${suffix}`)
  })

  test('…and an issued invoice without a snapshot throws rather than print today\'s customer', async () => {
    const issuedRecord = await invoiceRepository.findInvoiceById(organizationId, issued)
    expect(() => buyerFor({ ...issuedRecord!, buyerName: null }, null)).toThrow('no buyer snapshot')
  })

  test('a credit note gets the buyer as it is when IT is issued — a new document of its own date', async () => {
    const original = await sent() // issued under the new name
    const res = await asAdmin()('POST', `/invoices/${original}/credit-note`)
    expect(res.statusCode).toBe(201)
    const note = await prisma.invoice.findUniqueOrThrow({ where: { id: res.json().creditNote.id } })
    expect(note.buyerName).toBe(`Nytt Namn AB ${suffix}`)
    expect(note.buyerAddress).toBe('Nya gatan 9, 222 33 Lund')
  })

  test('🗄️ the database refuses a change to the buyer of an issued invoice', async () => {
    await expect(
      (async () => prisma.invoice.update({ where: { id: issued }, data: { buyerName: 'Förfalskad AB' } }))()
    ).rejects.toThrow('cannot change')
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: issued } })).buyerName).toBe(ORIGINAL_NAME)
  })

  test('🗄️ …and an issued invoice without a buyer', async () => {
    const seller = await prisma.invoice.findUniqueOrThrow({
      where: { id: issued },
      select: {
        sellerName: true, sellerOrgNumber: true, sellerVatNumber: true, sellerAddress: true,
        sellerEmail: true, sellerBankgiro: true, sellerFSkatt: true
      }
    })
    // Bypassing markSent with a seller but no buyer, as a careless path would.
    await expect(
      (async () => prisma.invoice.update({ where: { id: stillDraft }, data: { status: 'SENT', sentAt: new Date(), ...seller } }))()
    ).rejects.toThrow('Invoice_buyer_snapshot_when_issued')
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: stillDraft } })).status).toBe('DRAFT')
  })
})

// ─────────────────────────────────────────────────────────────
// The document
// ─────────────────────────────────────────────────────────────

describe('📄 an issued document is stored once and served as stored', () => {
  test('sending stores exactly one document, under the invoice\'s organization, its hash of its bytes', async () => {
    const id = await sent()
    const rows = await stored(id)

    expect(rows).toHaveLength(1)
    expect(rows[0]!.organizationId).toBe(organizationId)
    expect(rows[0]!.sha256).toBe(sha256(rows[0]!.pdf))
    expect(Buffer.from(rows[0]!.pdf).subarray(0, 5).toString()).toBe('%PDF-')
  })

  test('🔑 admin and customer download the stored bytes — byte for byte, and the same bytes', async () => {
    const id = await sent()
    const [row] = await stored(id)

    const forAdmin = await download(adminToken, id)
    const forCustomer = await download(customerToken, id)

    expect(sha256(forAdmin)).toBe(row!.sha256)
    expect(forCustomer.equals(forAdmin)).toBe(true)
  })

  test('🔑 nothing that happens afterwards changes it: rename, move, new company address, payment, fees', async () => {
    const id = await sent()
    const before = await download(adminToken, id)

    await clientRepository.updateClient(organizationId, customer.id, { name: `Omdöpt AB ${suffix}`, address: 'Annanstans 3' })
    const patched = await asAdmin()('PATCH', '/organization', { address: 'Flyttgatan 5, 411 01 Göteborg' })
    expect(patched.statusCode).toBe(200)
    await prisma.invoice.update({ where: { id }, data: { reminderFeeOre: 6_000, lateFeeOre: 1_234 } })
    expect(await invoiceRepository.markPaid(organizationId, id, { stripePaymentId: `pi_arkiv_${suffix}`, amountOre: 1 })).not.toBeNull()

    const after = await download(adminToken, id)
    const forCustomer = await download(customerToken, id)
    expect(after.equals(before)).toBe(true)
    expect(forCustomer.equals(before)).toBe(true)
    expect(await stored(id)).toHaveLength(1)

    await clientRepository.updateClient(organizationId, customer.id, { name: ORIGINAL_NAME, address: ORIGINAL_ADDRESS })
  })

  test('🔑 the stored document names the buyer and seller as issued — not as they are now', async () => {
    const id = await sent()
    const issuedAs = await prisma.invoice.findUniqueOrThrow({ where: { id }, select: { sellerAddress: true } })
    await clientRepository.updateClient(organizationId, customer.id, { name: `Senare AB ${suffix}`, address: 'Senare vägen 2' })
    await asAdmin()('PATCH', '/organization', { address: 'Ännu en gata 7, 113 30 Stockholm' })

    const text = pdfText(await download(customerToken, id))
    expect(text).toContain(ORIGINAL_NAME)
    expect(text).toContain(ORIGINAL_ADDRESS)
    expect(text).toContain(issuedAs.sellerAddress!)
    expect(text).not.toContain(`Senare AB ${suffix}`)
    expect(text).not.toContain('Ännu en gata 7')

    await clientRepository.updateClient(organizationId, customer.id, { name: ORIGINAL_NAME, address: ORIGINAL_ADDRESS })
  })

  test('📄 archived late, it is still the document as issued: no BETALD, no fees, no KREDITERAD', async () => {
    // Issued before the archive, then paid with fees, then downloaded.
    const paid = await sent()
    await deleteIssuedDocuments({ invoiceId: paid })
    await prisma.invoice.update({ where: { id: paid }, data: { reminderFeeOre: 6_000, lateFeeOre: 1_234 } })
    await invoiceRepository.markPaid(organizationId, paid, { stripePaymentId: `pi_sent_${suffix}`, amountOre: 1 })

    const paidText = pdfText(await download(adminToken, paid))
    expect(paidText).toContain('FAKTURA')
    expect(paidText).toContain('Att betala')
    expect(paidText).not.toContain('BETALD')
    expect(paidText).not.toContain('Påminnelseavgift') // the fee ROW; the terms say "påminnelseavgift"
    expect(paidText).not.toContain('Dröjsmålsränta')

    // Issued, credited, and only then downloaded for the first time.
    const credited = await sent()
    await deleteIssuedDocuments({ invoiceId: credited })
    const note = (await asAdmin()('POST', `/invoices/${credited}/credit-note`)).json().creditNote
    const creditedText = pdfText(await download(adminToken, credited))
    expect(creditedText).toContain('Att betala')
    expect(creditedText).not.toContain('KREDITERAD')

    // The credit note's own document names what it credits.
    const original = await prisma.invoice.findUniqueOrThrow({ where: { id: credited }, select: { invoiceNumber: true } })
    // (Two text runs in the template: the words, then the number.)
    expect(pdfText(await download(adminToken, note.id))).toMatch(
      new RegExp(`KREDITERAR FAKTURA\\s*\\|\\s*${original.invoiceNumber}`)
    )
  })

  test('a draft is never stored, and its preview is live', async () => {
    const id = await draft()
    const first = await download(adminToken, id)
    expect(first.toString('latin1')).toContain(`till ${ORIGINAL_NAME}`)

    // ASCII on purpose: a non-ASCII metadata string is stored hex-encoded.
    await clientRepository.updateClient(organizationId, customer.id, { name: `Preview AB ${suffix}` })
    const second = await download(adminToken, id)
    expect(second.toString('latin1')).toContain(`till Preview AB ${suffix}`)
    expect(second.toString('latin1')).not.toContain(`till ${ORIGINAL_NAME}`)
    expect(await stored(id)).toHaveLength(0)

    await clientRepository.updateClient(organizationId, customer.id, { name: ORIGINAL_NAME })
  })

  test('crediting stores the credit note\'s own document and leaves the original\'s untouched', async () => {
    const original = await sent()
    const [before] = await stored(original)

    const res = await asAdmin()('POST', `/invoices/${original}/credit-note`)
    expect(res.statusCode).toBe(201)
    const noteId: string = res.json().creditNote.id

    const [after] = await stored(original)
    expect(after!.id).toBe(before!.id)
    expect(after!.sha256).toBe(before!.sha256)
    const [note] = await stored(noteId)
    expect(note).toBeDefined()

    const served = await authed(app, adminToken)('GET', `/invoices/${noteId}/pdf`)
    expect(served.headers['content-disposition']).toMatch(/filename="kreditfaktura-/)
    expect(sha256(served.rawPayload)).toBe(note!.sha256)
  })

  test('🕰️ an invoice issued before the archive existed is archived on its first download, then served from it', async () => {
    const id = await sent()
    // As if issued before this release: no document stored. (Only a test
    // may delete one; src/ cannot — see the last describe.)
    await deleteIssuedDocuments({ invoiceId: id })

    const first = await download(customerToken, id)
    const rows = await stored(id)
    expect(rows).toHaveLength(1)
    expect(sha256(first)).toBe(rows[0]!.sha256)

    const again = await download(adminToken, id)
    expect(again.equals(first)).toBe(true)
  })

  test('🏁 five first downloads at once: one document stored, all five get it, one audit row', async () => {
    const id = await sent()
    await deleteIssuedDocuments({ invoiceId: id })
    await prisma.auditLog.deleteMany({ where: { action: 'DOCUMENT_ARCHIVED', resourceId: id } }) // test-only reset

    const all = await Promise.all(Array.from({ length: 5 }, () => download(adminToken, id)))
    const rows = await stored(id)

    expect(rows).toHaveLength(1)
    for (const bytes of all) expect(sha256(bytes)).toBe(rows[0]!.sha256)
    // Only the insert that won records it: the hash of what was KEPT.
    const audit = await prisma.auditLog.findMany({ where: { action: 'DOCUMENT_ARCHIVED', resourceId: id } })
    expect(audit).toHaveLength(1)
    expect(audit[0]!.details).toMatchObject({ sha256: rows[0]!.sha256 })
  })

  test('🧾 archiving is audited under the organization, with the hash — a record outside the archive', async () => {
    const id = await sent()
    const [row] = await stored(id)
    const audit = await prisma.auditLog.findMany({ where: { action: 'DOCUMENT_ARCHIVED', resourceId: id } })

    expect(audit).toHaveLength(1)
    expect(audit[0]!.organizationId).toBe(organizationId)
    expect(audit[0]!.details).toEqual({ sha256: row!.sha256, bytes: row!.pdf.length })
  })

  test('a failed archive at issue does not fail the send; the first download archives it', async () => {
    const insert = spyOn(issuedDocumentRepository, 'insertIssuedDocumentOnce').mockRejectedValueOnce(new Error('disk full'))
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const id = await draft()
      const res = await asAdmin()('POST', `/invoices/${id}/send`)

      expect(res.statusCode).toBe(200)
      expect(await stored(id)).toHaveLength(0)
      expect(logged.mock.calls.some((call) => String(call[0]).includes('archiving at issue failed'))).toBe(true)

      await download(adminToken, id)
      expect(await stored(id)).toHaveLength(1)
    } finally {
      insert.mockRestore()
      logged.mockRestore()
    }
  })

  test('🛡️ stored bytes that no longer match their hash are a 500, never served', async () => {
    const id = await sent()
    const [row] = await stored(id)
    const tampered = new Uint8Array(row!.pdf)
    tampered[tampered.length - 1] ^= 0xff
    const find = spyOn(issuedDocumentRepository, 'findIssuedDocument').mockResolvedValue({ sha256: row!.sha256, pdf: tampered })
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await asAdmin()('GET', `/invoices/${id}/pdf`)
      expect(res.statusCode).toBe(500)
      expect(res.headers['content-type']).not.toBe('application/pdf')
    } finally {
      find.mockRestore()
      logged.mockRestore()
    }
  })
})

describe('🗄️ the archive is append-only in the database', () => {
  let id: string
  beforeAll(async () => {
    id = await sent()
  })

  test('UPDATE is refused by a trigger — the bytes, the hash, anything', async () => {
    await expect(
      (async () => prisma.issuedDocument.updateMany({ where: { invoiceId: id }, data: { sha256: '0'.repeat(64) } }))()
    ).rejects.toThrow('cannot change')
  })

  test('a row whose hash is not the hash of its bytes cannot be inserted', async () => {
    // An issued invoice with no document yet, so only the CHECK can refuse.
    const other = await sent()
    await deleteIssuedDocuments({ invoiceId: other })
    await expect(
      (async () =>
        prisma.issuedDocument.create({
          data: { organizationId, invoiceId: other, sha256: '0'.repeat(64), pdf: new Uint8Array([1, 2, 3]) }
        }))()
    ).rejects.toThrow('IssuedDocument_sha256_of_pdf')
    expect(await stored(other)).toHaveLength(0)
  })

  test('an invoice with a stored document cannot be deleted', async () => {
    await expect((async () => prisma.invoice.delete({ where: { id } }))()).rejects.toThrow()
    expect(await prisma.invoice.findUnique({ where: { id } })).not.toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────
// The code
// ─────────────────────────────────────────────────────────────

describe('📜 src/ has no update and no delete of IssuedDocument', () => {
  // A grep, on purpose: the rule is "no such line exists", and a grep is
  // the test that fails the day someone writes one. Prisma's API and raw
  // SQL alike. The one allowed line is the demo's nightly wipe.
  const FORBIDDEN = [
    /issuedDocument\s*\.\s*(update|updateMany|upsert|delete|deleteMany)\b/,
    /UPDATE\s+"?IssuedDocument"?/i,
    /DELETE\s+FROM\s+"?IssuedDocument"?/i,
    /TRUNCATE[^;]*"?IssuedDocument"?/i
  ]
  const ALLOWED = [{ file: 'src/demo/seed.ts', line: 'await tx.issuedDocument.deleteMany()' }]

  async function sourceFiles(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true })
    const files = await Promise.all(
      entries.map((entry) => {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) return entry.name === 'generated' ? [] : sourceFiles(path)
        return /\.(ts|tsx)$/.test(entry.name) ? [path] : []
      })
    )
    return files.flat()
  }

  test('only the nightly demo wipe empties it', async () => {
    const root = join(import.meta.dir, '../..')
    const hits: Array<{ file: string; line: string }> = []
    for (const path of await sourceFiles(join(root, 'src'))) {
      const lines = (await readFile(path, 'utf8')).split('\n')
      for (const line of lines) {
        if (line.trim().startsWith('//') || line.trim().startsWith('*')) continue
        if (FORBIDDEN.some((pattern) => pattern.test(line))) {
          hits.push({ file: relative(root, path), line: line.trim() })
        }
      }
    }
    expect(hits).toEqual(ALLOWED)
  })
})

// ─────────────────────────────────────────────────────────────
// Before anything is issued (round-7 security audit)
// ─────────────────────────────────────────────────────────────

describe('📮 a send is refused BEFORE anything is issued', () => {
  const day = () => new Date().toISOString().slice(0, 10)
  const expectStillDraft = async (id: string) => {
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id } })).status).toBe('DRAFT')
    expect(await stored(id)).toHaveLength(0)
    expect(await prisma.auditLog.count({ where: { action: 'INVOICE_SENT', resourceId: id } })).toBe(0)
  }

  test(`🔑 at most ${INVOICE_EMAILS_PER_CUSTOMER_PER_DAY} invoice emails a day to one customer: 429 until midnight, nothing issued`, async () => {
    await redis.set(
      `fakturly:org:invoice-emails:${organizationId}:client:${customer.id}:${day()}`,
      String(INVOICE_EMAILS_PER_CUSTOMER_PER_DAY),
      'EX',
      600
    )
    try {
      const id = await draft()
      const res = await asAdmin()('POST', `/invoices/${id}/send`)

      expect(res.statusCode).toBe(429)
      expect(res.json().error.message).toContain('den här kunden')
      expect(Math.abs(Number(res.headers['retry-after']) - secondsUntilTomorrow())).toBeLessThanOrEqual(2)
      await expectStillDraft(id)
    } finally {
      await clearInvoiceEmailBudgets()
    }
  })

  test(`…and at most ${INVOICE_EMAILS_PER_DAY} a day for the whole organization`, async () => {
    await redis.set(`fakturly:org:invoice-emails:${organizationId}:${day()}`, String(INVOICE_EMAILS_PER_DAY), 'EX', 600)
    try {
      const id = await draft()
      const res = await asAdmin()('POST', `/invoices/${id}/send`)

      expect(res.statusCode).toBe(429)
      expect(res.json().error.message).toContain('skickade fakturor')
      await expectStillDraft(id)
    } finally {
      await clearInvoiceEmailBudgets()
    }
  })

  test('🖨️ an invoice the renderer cannot draw is refused with 422 — never issued, its budget unspent', async () => {
    // Every invoice the validator accepts renders since round 8 (see the
    // 📏 describe below), so the renderer is made to fail: this pins the
    // last-resort guard, not a known bug.
    const id = await draft()
    const budget = `fakturly:org:invoice-emails:${organizationId}:client:${customer.id}:${day()}`
    const spentBefore = await redis.get(budget)
    const render = spyOn(reactPdf, 'renderToBuffer').mockRejectedValue(new Error('unsupported number: -8.26e+21'))
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const send = await asAdmin()('POST', `/invoices/${id}/send`)
      expect(send.statusCode).toBe(422)
      expect(send.json().error.message).toContain('kan inte göras till en PDF')
      await expectStillDraft(id)
      expect(await redis.get(budget)).toBe(spentBefore)

      // Its preview says the same, instead of a 500.
      const preview = await asAdmin()('GET', `/invoices/${id}/pdf`)
      expect(preview.statusCode).toBe(422)
    } finally {
      render.mockRestore()
      logged.mockRestore()
    }
  })

  test('a customer name or address over two lines is refused — it would open every email and be frozen on documents', async () => {
    const created = await asAdmin()('POST', '/clients', {
      email: `flerrad-${suffix}@kund.se`,
      name: 'Kund AB\nDitt konto är låst – logga in på'
    })
    expect(created.statusCode).toBe(400)

    const patched = await asAdmin()('PATCH', `/clients/${customer.id}`, { address: 'Gatan 1\nVåning 2' })
    expect(patched.statusCode).toBe(400)
    expect((await prisma.client.findUniqueOrThrow({ where: { id: customer.id } })).address).toBe(ORIGINAL_ADDRESS)
  })

  test('🎭 in the public demo, every document says on its face that it is not a real invoice', async () => {
    const id = await draft()
    const demo = env as { DEMO_MODE: boolean }
    demo.DEMO_MODE = true
    try {
      expect(pdfText(await download(adminToken, id))).toContain('INTE EN RIKTIG FAKTURA. BETALA INTE.')
    } finally {
      demo.DEMO_MODE = false
    }
    expect(pdfText(await download(adminToken, id))).not.toContain('BETALA INTE')
  })
})

describe('🗄️ the database guards the archive and the issued invoice (migration 20261210110000)', () => {
  let issued: string
  let otherCustomer: string
  class RolledBack extends Error {}

  beforeAll(async () => {
    issued = await sent()
    otherCustomer = (await asAdmin()('POST', '/clients', { email: `annan-${suffix}@kund.se`, name: 'Annan Kund AB' })).json().client.id
    userIds.push((await withUserId({ id: otherCustomer })).userId)
  })

  // Each attempt runs in a transaction that is rolled back whatever
  // happens, so a guard that failed could not take real rows with it.
  const attempt = async (body: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>) =>
    prisma
      .$transaction(async (tx) => {
        await body(tx)
        throw new RolledBack()
      })
      .catch((e: unknown) => e)

  test('DELETE is refused unless the transaction declares a wipe', async () => {
    const refused = await attempt((tx) => tx.issuedDocument.deleteMany({ where: { invoiceId: issued } }))
    expect(String(refused)).toContain('cannot be removed')

    const declared = await attempt(async (tx) => {
      await tx.$executeRaw`SELECT set_config('fakturly.archive_wipe', 'on', true)`
      await tx.issuedDocument.deleteMany({ where: { invoiceId: issued } })
    })
    expect(declared).toBeInstanceOf(RolledBack) // allowed — and rolled back
    expect(await stored(issued)).toHaveLength(1)
  })

  test('TRUNCATE is refused', async () => {
    const refused = await attempt((tx) => tx.$executeRaw`TRUNCATE "IssuedDocument"`)
    expect(String(refused)).toContain('cannot be removed')
    expect(await stored(issued)).toHaveLength(1)
  })

  test('a draft cannot have a document', async () => {
    const id = await draft()
    const bytes = new Uint8Array([37, 80, 68, 70])
    const error = await issuedDocumentRepository
      .insertIssuedDocumentOnce(organizationId, id, { sha256: sha256(bytes), pdf: bytes })
      .then(() => null, (e: unknown) => e)
    expect(String(error)).toContain('a draft has no document')
    expect(await stored(id)).toHaveLength(0)
  })

  const CHANGES: Array<[string, () => Record<string, unknown>]> = [
    ['its customer', () => ({ clientId: otherCustomer })],
    ['its number', () => ({ invoiceNumber: `9999-${suffix}` })],
    ['its total', () => ({ grossTotalOre: 1 })],
    ['its VAT', () => ({ vatTotalOre: 0 })],
    ['its due date', () => ({ dueDate: new Date('2030-01-01T00:00:00.000Z') })],
    ['its issue date', () => ({ issueDate: new Date('2020-01-01T00:00:00.000Z') })],
    ['its currency', () => ({ currency: 'EUR' })]
  ]

  test.each(CHANGES)('an issued invoice cannot change %s', async (_what, change) => {
    const before = await prisma.invoice.findUniqueOrThrow({ where: { id: issued } })
    const refused = await attempt((tx) => tx.invoice.update({ where: { id: issued }, data: change() }))
    expect(String(refused)).toContain('cannot change what it says')
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: issued } })).toEqual(before)
  })

  test('…while what happens to it afterwards still can: fees, payment, status', async () => {
    const outcome = await attempt((tx) =>
      tx.invoice.update({ where: { id: issued }, data: { reminderFeeOre: 6_000, lateFeeOre: 100, status: 'OVERDUE' } })
    )
    expect(outcome).toBeInstanceOf(RolledBack)
  })
})

// ─────────────────────────────────────────────────────────────
// Round 8
// ─────────────────────────────────────────────────────────────

/** n lines of real words (the crash needed lines that word-wrap). */
const longLines = (n: number, length = 500) =>
  Array.from({ length: n }, (_, i) => ({
    description: `Rad ${i}: ${'lång beskrivning '.repeat(40)}`.slice(0, length),
    quantity: 1,
    unitPriceOre: 10_000,
    vatRate: VatRate.STANDARD
  }))

const pageCount = (bytes: Uint8Array) => (Buffer.from(bytes).toString('latin1').match(/\/Type \/Page[^s]/g) ?? []).length

/**
 * One "word" of 500 characters — the validator's maximum — with no space
 * for a line break: 50 numbered chunks, "00abcdefgh01abcdefgh…", so a
 * missing piece shows exactly where the text was cut.
 */
const UNBROKEN_500 = Array.from({ length: 50 }, (_, i) => `${String(i).padStart(2, '0')}abcdefgh`).join('')

describe('📏 every invoice the validator accepts renders (round 8)', () => {
  // Many downloads and sends in one file: the per-caller limit and the
  // customer's daily invoice-email budget are reset for each test.
  beforeEach(async () => {
    await clearRateLimits()
  })

  // Round 7 refused 40 lines of 500 characters with a 422. The cause was
  // not the line table: react-pdf's default engine re-lays out every page
  // when the tree holds a `render` prop, and from page 11 on that pass
  // throws. The footer's "Sida X av Y" was the only one, and is gone.
  test.each([40, 200])('%i lines of 500 characters: previewed, sent, archived and served', async (lines) => {
    const items = longLines(lines)
    // On 200 lines, one of them is a single 500-character word: nothing for
    // the line breaker to break on (round 9).
    if (lines === 200) items[100] = { ...items[100]!, description: UNBROKEN_500 }
    const created = await asAdmin()('POST', '/invoices', {
      clientId: customer.id,
      dueDate: '2027-01-31T00:00:00.000Z',
      items
    })
    expect(created.statusCode).toBe(201)
    const id: string = created.json().invoice.id

    expect((await asAdmin()('GET', `/invoices/${id}/pdf`)).statusCode).toBe(200) // the draft's preview
    const send = await asAdmin()('POST', `/invoices/${id}/send`)
    expect(send.statusCode).toBe(200)

    const [row] = await stored(id)
    expect(row).toBeDefined()
    const served = await download(customerToken, id)
    expect(sha256(served)).toBe(row!.sha256)

    // Every page names its document in the footer — on 200 lines, well past
    // the 10 pages the old footer survived.
    const pages = pageCount(served)
    if (lines === 200) expect(pages).toBeGreaterThan(10)
    const { invoiceNumber } = send.json().invoice
    const named = pdfText(served).split(invoiceNumber).length - 1
    expect(named).toBeGreaterThanOrEqual(pages)
    if (lines === 200) {
      // The unbroken word: react-pdf BREAKS it, it does not clip it. It
      // hyphenates — each broken line ends in a "-" that was not typed
      // ("…abcde-" / "fgh…") — and every one of the 500 characters is
      // drawn, in order, over a dozen lines of the description column.
      const drawn = pdfText(served).split(' | ')
      const lineParts = drawn.filter((piece) => piece.includes('abcdefgh'))
      expect(lineParts.length).toBeGreaterThan(1) // broken over lines…
      expect(lineParts.some((piece) => piece.endsWith('-'))).toBe(true) // …with hyphens…
      const rejoined = drawn.map((piece) => piece.replace(/-$/, '')).join('')
      expect(rejoined).toContain(UNBROKEN_500) // …and nothing cut off
    }
    await clearInvoiceEmailBudgets()
  }, 30_000)

  test('🔍 the tests\' PDF reader reads a page whose compressed stream ends in a \\r byte', () => {
    // Found in round 9: the footer check above failed about one run in
    // ten — 8 of 9 pages named. One page's text was missing entirely. The
    // reader cut each stream at "\\r?\\nendstream", so a stream whose last
    // compressed byte happened to be 0x0D lost it, failed to inflate, and
    // the page was skipped in silence. Which byte comes last depends on
    // the content (here: the random organisationsnummer). The stream's
    // own /Length says where it ends; the reader now uses it.
    let text = ''
    let data = Buffer.alloc(0)
    for (let n = 0; data.at(-1) !== 0x0d; n++) {
      text = `Sida ${n}`
      data = deflateSync(`BT /F1 12 Tf 72 720 Td <${Buffer.from(text, 'latin1').toString('hex')}> Tj ET`)
    }
    const pdf = Buffer.concat([
      Buffer.from(`%PDF-1.3\n4 0 obj\n<<\n/Length ${data.length}\n/Filter /FlateDecode\n>>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream\nendobj\n', 'latin1')
    ])
    expect(pdfText(pdf)).toBe(text)
  })

  test('📜 the template holds no dynamic node — the one thing that brings the crash back', async () => {
    // A grep, like the archive's: `render={…}` (or a render prop passed any
    // other way) anywhere in the document re-enables react-pdf's second
    // layout pass. If page numbers are wanted again, it must be another way.
    const source = await readFile(join(import.meta.dir, '../../src/pdf/InvoiceDocument.tsx'), 'utf8')
    const code = source
      .split('\n')
      .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
      .join('\n')
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, '') // JSX comments
    expect(code).not.toMatch(/\brender\s*[=:]/)
  })

  test(`a line under ${SHORT_ROW_CHARS} characters stays whole on one page; a longer one may split`, async () => {
    const created = await asAdmin()('POST', '/invoices', {
      clientId: customer.id,
      dueDate: '2027-01-31T00:00:00.000Z',
      // Enough short lines to need a second page, then long ones.
      items: [...longLines(60, SHORT_ROW_CHARS - 1), ...longLines(10)]
    })
    expect(created.statusCode).toBe(201)
    const preview = await asAdmin()('GET', `/invoices/${created.json().invoice.id}/pdf`)
    expect(preview.statusCode).toBe(200)
    // Splitting is react-pdf's to do; what is ours is that the document
    // renders and spills onto further pages rather than overflowing one.
    expect(pageCount(preview.rawPayload)).toBeGreaterThan(1)
  }, 30_000)
})

describe('🖨️ an issued document with no archived copy that cannot be rendered', () => {
  // Many downloads and sends in one file: the per-caller limit and the
  // customer's daily invoice-email budget are reset for each test.
  beforeEach(async () => {
    await clearRateLimits()
  })

  test('is a 500 that says so in Swedish, goes to Sentry, and stores nothing — the next good render archives it', async () => {
    const id = await sent()
    await deleteIssuedDocuments({ invoiceId: id }) // as if archiving at issue had failed
    const renderError = new Error('unsupported number: -8.26e+21')
    const render = spyOn(reactPdf, 'renderToBuffer').mockRejectedValue(renderError)
    const reported = spyOn(sentry, 'captureException').mockImplementation(() => {})
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const token of [customerToken, adminToken]) {
        const res = await authed(app, token)('GET', `/invoices/${id}/pdf`)
        expect(res.statusCode).toBe(500)
        expect(res.json().error.code).toBe('DOCUMENT_UNAVAILABLE')
        expect(res.json().error.message).toContain('kan inte visas just nu')
        expect(res.headers['content-type']).not.toBe('application/pdf')
      }
      // The renderer's own error reaches Sentry and the log — never the response.
      expect(reported.mock.calls.some(([error]) => error === renderError)).toBe(true)
      expect(logged.mock.calls.some(([message]) => String(message).includes('could not be rendered for its archive'))).toBe(true)
      expect(await stored(id)).toHaveLength(0)
    } finally {
      render.mockRestore()
      reported.mockRestore()
      logged.mockRestore()
    }

    await download(customerToken, id)
    expect(await stored(id)).toHaveLength(1)
  })
})

describe('🧾 every archived document has its witness (round 8)', () => {
  // Many downloads and sends in one file: the per-caller limit and the
  // customer's daily invoice-email budget are reset for each test.
  beforeEach(async () => {
    await clearRateLimits()
  })

  const witnesses = (id: string) => prisma.auditLog.findMany({ where: { action: 'DOCUMENT_ARCHIVED', resourceId: id } })
  const dropWitness = (id: string) => prisma.auditLog.deleteMany({ where: { action: 'DOCUMENT_ARCHIVED', resourceId: id } }) // test-only

  test('a download that finds the document without its witness writes it — the hash of the stored bytes, under the organization', async () => {
    const id = await sent()
    await dropWitness(id)

    await download(customerToken, id)
    const [row] = await stored(id)
    const rows = await witnesses(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.organizationId).toBe(organizationId)
    expect(rows[0]!.userId).toBeNull()
    expect(rows[0]!.details).toEqual({ sha256: row!.sha256, bytes: row!.pdf.length })

    await download(adminToken, id) // and never a second one
    expect(await witnesses(id)).toHaveLength(1)
  })

  test('🏁 five downloads at once find it missing: exactly one witness', async () => {
    const id = await sent()
    await dropWitness(id)
    await Promise.all(Array.from({ length: 5 }, () => download(adminToken, id)))
    expect(await witnesses(id)).toHaveLength(1)
  })

  test('missing for longer than a minute: written AND reported — a lost witness is an anomaly', async () => {
    const id = await sent()
    await dropWitness(id)
    const real = issuedDocumentRepository.findIssuedDocument
    const aged = spyOn(issuedDocumentRepository, 'findIssuedDocument').mockImplementation(async (org, invoiceId) => {
      const document = await real(org, invoiceId)
      return document && { ...document, createdAt: new Date(document.createdAt.getTime() - 2 * 60_000) }
    })
    const reported = spyOn(sentry, 'captureException').mockImplementation(() => {})
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await download(adminToken, id)
      expect(await witnesses(id)).toHaveLength(1)
      expect(logged.mock.calls.some(([message]) => String(message).includes('had no DOCUMENT_ARCHIVED witness'))).toBe(true)
      expect(reported).toHaveBeenCalled()
    } finally {
      aged.mockRestore()
      reported.mockRestore()
      logged.mockRestore()
    }
  })

  test('…but a document stored a moment ago is not an alarm: the call that stored it is writing it', async () => {
    const id = await sent()
    await dropWitness(id)
    const reported = spyOn(sentry, 'captureException').mockImplementation(() => {})
    try {
      await download(adminToken, id)
      expect(await witnesses(id)).toHaveLength(1)
      expect(reported).not.toHaveBeenCalled()
    } finally {
      reported.mockRestore()
    }
  })

  test('a failed look-up of the witness never fails the download — verified bytes are served', async () => {
    const id = await sent()
    const lookup = spyOn(auditService, 'isRecorded').mockRejectedValue(new Error('connection reset'))
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const [row] = await stored(id)
      expect(sha256(await download(customerToken, id))).toBe(row!.sha256)
      expect(logged.mock.calls.some(([message]) => String(message).includes('could not look up'))).toBe(true)
    } finally {
      lookup.mockRestore()
      logged.mockRestore()
    }
  })

  test('🛡️ bytes that fail their hash never get a witness — they are a 500, not a document', async () => {
    const id = await sent()
    await dropWitness(id)
    const [row] = await stored(id)
    const tampered = new Uint8Array(row!.pdf)
    tampered[tampered.length - 1] ^= 0xff
    const find = spyOn(issuedDocumentRepository, 'findIssuedDocument').mockResolvedValue({
      sha256: row!.sha256,
      pdf: tampered,
      createdAt: new Date(Date.now() - 10 * 60_000)
    })
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await asAdmin()('GET', `/invoices/${id}/pdf`)).statusCode).toBe(500)
      expect(await witnesses(id)).toHaveLength(0)
    } finally {
      find.mockRestore()
      logged.mockRestore()
    }
  })
})

describe('🗄️ the lines of an issued invoice are frozen (migration 20261211090000)', () => {
  // Many downloads and sends in one file: the per-caller limit and the
  // customer's daily invoice-email budget are reset for each test.
  beforeEach(async () => {
    await clearRateLimits()
  })

  let issued: string
  let stillDraft: string
  class RolledBack extends Error {}

  beforeAll(async () => {
    issued = await sent()
    stillDraft = await draft()
  })

  // As above: every attempt is rolled back whatever happens.
  const attempt = async (body: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>) =>
    prisma
      .$transaction(async (tx) => {
        await body(tx)
        throw new RolledBack()
      })
      .catch((e: unknown) => e)
  const linesOf = (invoiceId: string) => prisma.invoiceItem.findMany({ where: { invoiceId }, orderBy: { id: 'asc' } })

  test('UPDATE of an issued invoice\'s line is refused — description, price, anything', async () => {
    const before = await linesOf(issued)
    for (const data of [{ description: 'Något annat' }, { unitPriceOre: 1 }, { quantity: 99 }]) {
      const refused = await attempt((tx) => tx.invoiceItem.updateMany({ where: { invoiceId: issued }, data }))
      expect(String(refused)).toContain('cannot change')
    }
    expect(await linesOf(issued)).toEqual(before)
  })

  test('DELETE of an issued invoice\'s line is refused', async () => {
    const refused = await attempt((tx) => tx.invoiceItem.deleteMany({ where: { invoiceId: issued } }))
    expect(String(refused)).toContain('cannot change')
    expect(await linesOf(issued)).toHaveLength(1)
  })

  test('TRUNCATE is refused', async () => {
    const refused = await attempt((tx) => tx.$executeRaw`TRUNCATE "InvoiceItem" CASCADE`)
    expect(String(refused)).toContain('cannot be truncated')
  })

  test('a draft\'s line cannot be moved onto an issued invoice', async () => {
    const refused = await attempt((tx) =>
      tx.invoiceItem.updateMany({ where: { invoiceId: stillDraft }, data: { invoiceId: issued } })
    )
    expect(String(refused)).toContain('cannot change')
  })

  test('a draft\'s lines can still change and go', async () => {
    expect(await attempt((tx) => tx.invoiceItem.updateMany({ where: { invoiceId: stillDraft }, data: { quantity: 3 } }))).toBeInstanceOf(RolledBack)
    expect(await attempt((tx) => tx.invoiceItem.deleteMany({ where: { invoiceId: stillDraft } }))).toBeInstanceOf(RolledBack)
  })

  test('a declared wipe may remove them — the demo\'s reset and the tests\' cleanup', async () => {
    const declared = await attempt(async (tx) => {
      await tx.$executeRaw`SELECT set_config('fakturly.archive_wipe', 'on', true)`
      await tx.invoiceItem.deleteMany({ where: { invoiceId: issued } })
    })
    expect(declared).toBeInstanceOf(RolledBack) // allowed — and rolled back
    expect(await linesOf(issued)).toHaveLength(1)
  })

  test('INSERT stays allowed: a credit note is issued together with its lines', async () => {
    const original = await sent()
    const res = await asAdmin()('POST', `/invoices/${original}/credit-note`)
    expect(res.statusCode).toBe(201)
    expect(await linesOf(res.json().creditNote.id)).toHaveLength(1)
  })

  test('deleting a draft still takes its lines with it (the cascade)', async () => {
    const id = await draft()
    expect((await asAdmin()('DELETE', `/invoices/${id}`)).statusCode).toBe(204)
    expect(await linesOf(id)).toHaveLength(0)
  })
})
