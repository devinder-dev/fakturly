// demo-seed.test.ts — the showcase dataset is built by the real code paths.
//
// GATED. This test WIPES THE DATABASE, which is what the demo reset is for
// and exactly what nobody wants from `bun test` against their local data.
// It runs only when ALLOW_DB_WIPE=1 — set in CI, where the database is
// created for the run and thrown away after it.
//
// Run locally, deliberately:  ALLOW_DB_WIPE=1 bun test tests/integration/demo-seed
//
// Two companies since phase 6 (ADR 56). Most checks run PER ORGANIZATION:
// a series, a ledger and an archive belong to one company, and a check over
// the whole table would pass for two halves that are each wrong.

import { describe, test, expect, beforeAll } from 'bun:test'
import { randomInt } from 'node:crypto'
import { resetDemoData, DEMO_ACCOUNTS, DEMO_ORG_NUMBERS } from '../../src/demo/seed.ts'
import { lastDemoResetAt } from '../../src/demo/catchUp.ts'
import {
  prisma,
  pdfText,
  buildTestApp,
  clearRateLimits,
  createTestOrganization,
  cleanupOrganizations
} from '../helpers.ts'

const allowed = process.env.ALLOW_DB_WIPE === '1'
const NOW = new Date('2026-09-04T10:00:00Z')

type Summary = Awaited<ReturnType<typeof resetDemoData>>

/** The demo's companies, first-seeded first, with their ids. */
async function demoOrganizations() {
  return prisma.organization.findMany({
    where: { orgNumber: { in: [...DEMO_ORG_NUMBERS] } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, orgNumber: true }
  })
}

async function login(email: string, password: string) {
  const app = await buildTestApp()
  await clearRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password },
    remoteAddress: '198.51.100.140'
  })
  return { app, res }
}

describe.skipIf(!allowed)('resetDemoData', () => {
  let summary: Summary
  let resetStartedAt: Date

  beforeAll(async () => {
    resetStartedAt = new Date()
    // The opt-out: this database is shared with every other test file, and
    // a company one of them left behind must not stop the run. Refusing is
    // the default, and is tested below.
    summary = await resetDemoData(NOW, { allowUnknownOrganizations: true })
  })

  test('⏰ a finished reset is what the boot catch-up reads as "last reset": the real moment it ran', async () => {
    // NOW above is a pretend date for the dataset; the logins' createdAt is
    // the database's own clock. The catch-up must see the real moment, or a
    // fresh demo would look months old and be rebuilt on every boot.
    const lastResetAt = await lastDemoResetAt()
    expect(lastResetAt).not.toBeNull()
    const toleranceMs = 5_000 // same machine, but two clocks (Bun and Postgres)
    expect(lastResetAt!.getTime()).toBeGreaterThanOrEqual(resetStartedAt.getTime() - toleranceMs)
    expect(lastResetAt!.getTime()).toBeLessThanOrEqual(Date.now() + toleranceMs)
  })

  test('🏢 two companies, in seeding order, and nothing else', async () => {
    const organizations = await prisma.organization.findMany({ orderBy: { createdAt: 'asc' }, select: { name: true, orgNumber: true } })
    expect(organizations.map((o) => o.name)).toEqual(['Fakturly Demo AB', 'Bergström Konsult AB'])
    expect(organizations.map((o) => o.orgNumber)).toEqual([...DEMO_ORG_NUMBERS])
    expect(summary.organizations).toBe(2)
    expect(summary.byOrganization.map((o) => o.name)).toEqual(['Fakturly Demo AB', 'Bergström Konsult AB'])
  })

  test('the three advertised accounts log in — each admin into their own company', async () => {
    const [first, second] = await demoOrganizations()

    for (const [account, organizationId] of [
      [DEMO_ACCOUNTS.admin, first!.id],
      [DEMO_ACCOUNTS.otherAdmin, second!.id]
    ] as const) {
      const { app, res } = await login(account.email, account.password)
      expect(res.statusCode).toBe(200)
      const me = await app.inject({ method: 'GET', url: '/auth/me', headers: { authorization: `Bearer ${res.json().accessToken}` } })
      expect(me.json().user.organization.id).toBe(organizationId)
    }

    // The customer buys from both: one login, both sellers' invoices.
    const { app, res } = await login(DEMO_ACCOUNTS.client.email, DEMO_ACCOUNTS.client.password)
    expect(res.statusCode).toBe(200)
    const list = await app.inject({
      method: 'GET',
      url: '/invoices?limit=100',
      headers: { authorization: `Bearer ${res.json().accessToken}` }
    })
    const sellers = new Set(list.json().invoices.map((invoice: { seller: { name: string } }) => invoice.seller.name))
    expect(sellers).toEqual(new Set(['Fakturly Demo AB', 'Bergström Konsult AB']))
  })

  test('🏢 everything belongs to its own company, the way each role belongs', async () => {
    const organizations = await demoOrganizations()

    for (const [index, organization] of organizations.entries()) {
      const expected = summary.byOrganization[index]!
      // Staff: one admin, in this organization.
      expect(await prisma.user.count({ where: { role: 'ADMIN', organizationId: organization.id } })).toBe(1)
      expect(await prisma.client.count({ where: { organizationId: organization.id } })).toBe(expected.clients)
      expect(await prisma.invoice.count({ where: { organizationId: organization.id } })).toBe(expected.invoices)
      // An invoice's customer record is its own company's (the composite FK
      // guarantees it; this says the seed did not need the FK to say no).
      expect(
        await prisma.invoice.count({ where: { organizationId: organization.id, client: { organizationId: { not: organization.id } } } })
      ).toBe(0)
    }

    // Customer logins: in no organization (ADR 56).
    expect(await prisma.user.count({ where: { role: 'CLIENT', organizationId: { not: null } } })).toBe(0)
    // Nordström Bygg AB: ONE login, a customer record with each seller.
    const showcase = await prisma.user.findUniqueOrThrow({
      where: { email: DEMO_ACCOUNTS.client.email },
      select: { clients: { select: { organizationId: true, firstSignInAt: true } } }
    })
    expect(showcase.clients.map((c) => c.organizationId).sort()).toEqual(organizations.map((o) => o.id).sort())
    expect(showcase.clients.every((c) => c.firstSignInAt !== null)).toBe(true)

    expect(await prisma.user.count()).toBe(summary.users)
    expect(await prisma.client.count()).toBe(summary.clients)
  })

  test('each company has its own unbroken series, starting at 0001', async () => {
    for (const organization of await demoOrganizations()) {
      const invoices = await prisma.invoice.findMany({
        where: { organizationId: organization.id },
        orderBy: { invoiceNumber: 'asc' },
        select: { invoiceNumber: true }
      })
      expect(invoices.length).toBeGreaterThan(0)
      invoices.forEach((invoice, index) => {
        expect(invoice.invoiceNumber).toBe(`${NOW.getUTCFullYear()}-${String(index + 1).padStart(4, '0')}`)
      })
    }
  })

  test('within each company, numbers increase with issue dates', async () => {
    for (const organization of await demoOrganizations()) {
      const invoices = await prisma.invoice.findMany({
        where: { organizationId: organization.id },
        orderBy: { invoiceNumber: 'asc' },
        select: { issueDate: true }
      })
      for (let i = 1; i < invoices.length; i += 1) {
        expect(invoices[i]!.issueDate >= invoices[i - 1]!.issueDate).toBe(true)
      }
    }
  })

  test('the summary counts each company from the database', async () => {
    for (const [index, organization] of (await demoOrganizations()).entries()) {
      const expected = summary.byOrganization[index]!
      const count = (where: object) => prisma.invoice.count({ where: { organizationId: organization.id, ...where } })
      expect(await count({ status: 'PAID' })).toBe(expected.paid)
      expect(await count({ status: 'DRAFT' })).toBe(expected.drafts)
      expect(await count({ status: 'CREDITED' })).toBe(expected.credited)
      expect(await count({ status: 'OVERDUE' })).toBe(expected.overdue)
      expect(await count({ reminderSentAt: { not: null } })).toBe(expected.reminded)
    }
    // The second company tells the smaller story: nothing reminded, and
    // overdue only as of today.
    expect(summary.byOrganization[1]!.reminded).toBe(0)
    expect(summary.byOrganization[1]!.overdue).toBeGreaterThan(0)
  })

  test('🔑 every sent invoice has a ledger row; drafts have none', async () => {
    const invoices = await prisma.invoice.findMany({
      select: { status: true, type: true, transactions: { select: { type: true } } }
    })

    for (const invoice of invoices) {
      const types = invoice.transactions.map((t) => t.type)
      // A credit note carries no ledger rows of its own: the rows that
      // cancel the debt sit on the invoice it credits (ADR 40).
      if (invoice.status === 'DRAFT' || invoice.type === 'CREDIT_NOTE') {
        expect(types).toHaveLength(0)
      } else {
        expect(types).toContain('INVOICE_CREATED')
      }
      if (invoice.status === 'PAID') expect(types).toContain('PAYMENT_RECEIVED')
      if (invoice.status === 'OVERDUE') expect(types).toContain('LATE_FEE_ADDED')
    }
  })

  test('📅 every ledger row is BORN with the date of what it records (none is re-dated afterwards)', async () => {
    const invoices = await prisma.invoice.findMany({
      where: { type: 'INVOICE' },
      select: {
        sentAt: true,
        paidAt: true,
        reminderSentAt: true,
        creditNotes: { select: { issueDate: true } },
        transactions: { select: { type: true, createdAt: true } }
      }
    })

    const sameMoment = (a: Date | null | undefined, b: Date) => expect(a?.getTime()).toBe(b.getTime())
    for (const invoice of invoices) {
      for (const row of invoice.transactions) {
        switch (row.type) {
          case 'INVOICE_CREATED':
            sameMoment(invoice.sentAt, row.createdAt)
            break
          case 'PAYMENT_RECEIVED':
            sameMoment(invoice.paidAt, row.createdAt)
            break
          case 'REMINDER_FEE_ADDED':
            sameMoment(invoice.reminderSentAt, row.createdAt)
            break
          case 'CREDIT_NOTE_ISSUED':
          case 'LATE_FEE_WAIVED':
          case 'REMINDER_FEE_WAIVED':
            sameMoment(invoice.creditNotes[0]?.issueDate, row.createdAt)
            break
          case 'LATE_FEE_ADDED':
            // Accrued by a run of the overdue job: a past one (the story's
            // reminder or late payment) or the final one, as of NOW.
            expect(row.createdAt > invoice.sentAt!).toBe(true)
            break
        }
        // History: never the future, never before the invoice was issued.
        expect(row.createdAt <= NOW).toBe(true)
        expect(row.createdAt >= invoice.sentAt!).toBe(true)
      }
    }

    // The story is spread over months, not all dated the day the seed ran.
    const months = await prisma.$queryRaw<Array<{ months: bigint }>>`
      SELECT COUNT(DISTINCT date_trunc('month', "createdAt")) AS months FROM "Transaction" WHERE "type" = 'INVOICE_CREATED'
    `
    expect(Number(months[0]!.months)).toBeGreaterThanOrEqual(6)
  })

  test('the second company was never touched by an overdue run in the past', async () => {
    const [, second] = await demoOrganizations()
    // Seeded after the first company's back-dated runs, and none of its own:
    // every interest row it has was written by the final run, as of NOW.
    const interest = await prisma.transaction.findMany({
      where: { organizationId: second!.id, type: 'LATE_FEE_ADDED' },
      select: { createdAt: true }
    })
    expect(interest.length).toBeGreaterThan(0)
    expect(interest.every((row) => row.createdAt.getTime() === NOW.getTime())).toBe(true)
    expect(await prisma.transaction.count({ where: { organizationId: second!.id, type: 'REMINDER_FEE_ADDED' } })).toBe(0)
  })

  test('overdue invoices carry interest that the ledger explains to the öre', async () => {
    const overdue = await prisma.invoice.findMany({
      where: { status: 'OVERDUE' },
      select: { lateFeeOre: true, transactions: { where: { type: 'LATE_FEE_ADDED' } } }
    })

    expect(overdue.length).toBeGreaterThan(0)
    for (const invoice of overdue) {
      const summed = invoice.transactions.reduce((total, row) => total + row.amountOre, 0)
      expect(summed).toBe(invoice.lateFeeOre)
    }
  })

  test('paid invoices settled for gross plus the interest owed that day', async () => {
    const paid = await prisma.invoice.findMany({
      where: { status: 'PAID' },
      select: { grossTotalOre: true, lateFeeOre: true, transactions: true }
    })

    expect(paid.length).toBeGreaterThan(0)
    for (const invoice of paid) {
      const received = invoice.transactions
        .filter((t) => t.type === 'PAYMENT_RECEIVED')
        .reduce((total, row) => total + row.amountOre, 0)
      expect(received).toBe(invoice.grossTotalOre + invoice.lateFeeOre)
    }
  })

  test('a credited invoice balances to zero and links to its credit note, in its own company', async () => {
    const credited = await prisma.invoice.findMany({
      where: { status: 'CREDITED' },
      select: { organizationId: true, transactions: true, creditNotes: { select: { type: true, organizationId: true } } }
    })
    expect(new Set(credited.map((invoice) => invoice.organizationId)).size).toBe(2) // one in each
    for (const invoice of credited) {
      expect(invoice.transactions.reduce((sum, row) => sum + row.amountOre, 0)).toBe(0)
      expect(invoice.creditNotes[0]?.type).toBe('CREDIT_NOTE')
      expect(invoice.creditNotes[0]?.organizationId).toBe(invoice.organizationId)
    }
  })

  test('📄 every issued document is archived with its seller, every draft is not, and each credit note is dated in the past', async () => {
    const invoices = await prisma.invoice.findMany({
      select: {
        status: true,
        type: true,
        issueDate: true,
        createdAt: true,
        organization: { select: { name: true } },
        issuedDocument: { select: { pdf: true } }
      }
    })
    for (const invoice of invoices) {
      expect(invoice.issuedDocument !== null).toBe(invoice.status !== 'DRAFT')
      // Each company's documents name that company — the seller snapshot
      // taken at issue, not the first organization's details for all.
      if (invoice.issuedDocument) expect(pdfText(invoice.issuedDocument.pdf)).toContain(invoice.organization.name)
    }
    // Dated by the service at issue — the archived file carries the same
    // date as the row, because nothing re-dates it afterwards.
    const notes = invoices.filter((invoice) => invoice.type === 'CREDIT_NOTE')
    expect(notes.length).toBeGreaterThan(0)
    const stockholmDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' })
    for (const note of notes) {
      expect(note.issueDate.getTime()).toBe(note.createdAt.getTime())
      expect(note.issueDate.getTime()).toBeLessThan(Date.now() - 60_000)
      // …and the stored document says that date, not the day the seed ran.
      expect(pdfText(note.issuedDocument!.pdf)).toContain(`Fakturadatum | ${stockholmDay.format(note.issueDate)}`)
    }
  })

  test("🧊 the wipe's permission ends with the wipe — the freeze triggers guard the new dataset", async () => {
    // The wipe declares itself with SET LOCAL; were it a plain SET, the
    // pooled connection would carry the permission into the next request.
    // (A Prisma query is a lazy "PrismaPromise", not a Promise: run it.)
    const outcome = (query: PromiseLike<unknown>) => Promise.resolve(query).then(() => 'allowed', () => 'refused')
    const issued = await prisma.invoice.findFirstOrThrow({ where: { status: 'SENT' }, select: { id: true } })
    expect(await outcome(prisma.issuedDocument.deleteMany({ where: { invoiceId: issued.id } }))).toBe('refused')
    expect(
      await outcome(prisma.invoiceItem.updateMany({ where: { invoiceId: issued.id }, data: { description: 'Ändrad i efterhand' } }))
    ).toBe('refused')
    expect(await prisma.issuedDocument.count({ where: { invoiceId: issued.id } })).toBe(1)
  })

  test('🛡️ by DEFAULT — no options, any environment — the wipe refuses a company the demo did not seed, and deletes nothing', async () => {
    // Round 10: the guard used to be on in production only, and NODE_ENV
    // defaults to development — so a `seed:demo` pointed at a shared
    // database wiped it. No options here: this is the default.
    const stranger = await createTestOrganization('Riktig Kund AB')
    try {
      const before = await prisma.invoice.count()
      const failure = await resetDemoData(NOW).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toContain('Refusing to wipe: 1 organization(s)')
      // A count, never the number: an organisationsnummer can be a person's.
      expect((failure as Error).message).not.toContain(stranger.orgNumber)

      // Nothing went: not the stranger, not the demo.
      expect(await prisma.organization.count({ where: { id: stranger.id } })).toBe(1)
      expect(await prisma.invoice.count()).toBe(before)
    } finally {
      await cleanupOrganizations([stranger.id])
    }
  })

  test('outside production, the explicit opt-out wipes a stranger as well', async () => {
    const stranger = await createTestOrganization('Kvarglömt Testbolag AB')
    const again = await resetDemoData(NOW, { allowUnknownOrganizations: true })
    expect(again).toEqual(summary)
    expect(await prisma.organization.count({ where: { id: stranger.id } })).toBe(0)
  })

  test('🔒 the wipe locks "Organization": a company created meanwhile waits for it, then is counted — never deleted unseen', async () => {
    // Without the lock, the check and the delete are two statements with a
    // gap between them: a company committed in that gap is deleted without
    // ever being counted. The race is a matter of milliseconds, so the test
    // does not try to hit it. It holds a company's INSERT open on a second
    // connection, starts the wipe, and asks PostgreSQL whether the wipe is
    // WAITING for that insert — which only the lock makes it do. Without
    // the lock the wipe never waits: it counts (the uncommitted company is
    // invisible), deletes, and carries on.
    const orgNumber = `${randomInt(100_000, 1_000_000)}-${randomInt(1000, 10_000)}`
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let markInserted!: (id: string) => void
    const inserted = new Promise<string>((resolve) => (markInserted = resolve))

    const holder = prisma.$transaction(
      async (tx) => {
        const organization = await tx.organization.create({
          data: { name: 'Mitt i rensningen AB', orgNumber, address: 'Testgatan 1, 111 11 Stockholm', email: 'faktura@mitt.example.se' },
          select: { id: true }
        })
        markInserted(organization.id)
        await held
      },
      { timeout: 30_000 }
    )
    const strangerId = await inserted

    const reset = resetDemoData(NOW).then(
      () => 'wiped',
      (error: Error) => error.message
    )

    let waited = false
    for (let attempt = 0; attempt < 100 && !waited; attempt += 1) {
      const rows = await prisma.$queryRaw<Array<{ waiting: bigint }>>`
        SELECT COUNT(*) AS waiting FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND query ILIKE 'LOCK TABLE "Organization"%'
      `
      waited = Number(rows[0]!.waiting) > 0
      if (!waited) await Bun.sleep(20)
    }

    release()
    await holder
    const outcome = await reset
    try {
      expect(waited).toBe(true)
      // Once the company is committed, the waiting wipe sees it — and refuses.
      expect(outcome).toContain('Refusing to wipe: 1 organization(s)')
      expect(await prisma.organization.count({ where: { id: strangerId } })).toBe(1)
    } finally {
      await cleanupOrganizations([strangerId])
    }
  })

  test('is idempotent — running twice gives the same dataset, guard on by default', async () => {
    // With only the demo's own companies present, the guard lets it through.
    const again = await resetDemoData(NOW)
    expect(again).toEqual(summary)
    expect(await prisma.invoice.count()).toBe(summary.invoices)
    expect(await prisma.user.count()).toBe(summary.users)
    expect(await prisma.organization.count()).toBe(summary.organizations)
  })
})
