// tenant-isolation.test.ts — no organization can see or touch another's data (ADR 56).
//
// The whole multi-tenancy design rests on one property: every query a staff
// member makes is scoped to their organization. Unit-testing each repository
// would prove each function; this proves the property, end to end, through
// the real routes — the way an attacker with a valid login would try it.
//
// Part 1 (phase 2): every route that takes an id, the lists, invoice
// creation, and a customer who buys from two sellers. Part 2 (phase 3): the
// aggregates — dashboard, reports, audit log — drafts hidden from customers,
// and a guard that fails when a new route has no row here.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import {
  buildTestApp,
  createTestTenant,
  withUserId,
  loginAs,
  authed,
  clearRateLimits,
  cleanupOrganizations,
  testPasswordHash,
  uniqueSuffix,
  registeredRoutes,
  deleteIssuedDocuments,
  prisma
} from '../helpers.ts'
import { peekLastNumber } from '../../src/repositories/invoiceNumber.repository.ts'
import { setChosenPassword } from '../../src/repositories/user.repository.ts'
import * as invoiceRepository from '../../src/repositories/invoice.repository.ts'
import * as clientRepository from '../../src/repositories/client.repository.ts'
import * as issuedDocumentRepository from '../../src/repositories/issuedDocument.repository.ts'
import { VatRate, stockholmYear } from '../../src/lib/money.ts'

const suffix = uniqueSuffix()
const ADMIN_A = `iso-admin-a-${suffix}@alfa.example.se`
const ADMIN_B = `iso-admin-b-${suffix}@beta.example.se`
const CUSTOMER = `iso-kund-${suffix}@kund.example.se`

/** Shaped like a cuid, belongs to nobody. The baseline every refusal is compared to. */
const NEVER_EXISTED = 'cnobodyeverhadthisid00000'

const ITEMS = [{ description: 'Konsulttimme', quantity: 2, unitPriceOre: 95_000, vatRate: VatRate.STANDARD }]

let app: FastifyInstance
let orgA: string
let orgB: string
let tokenA: string
let tokenB: string
let customerOfA: { id: string; userId: string }
let draftOfA: string
let sentOfA: string

const as = (token: string) => authed(app, token)

async function createInvoice(token: string, clientId: string, send: boolean): Promise<string> {
  const res = await as(token)('POST', '/invoices', {
    clientId,
    dueDate: '2026-12-31T00:00:00.000Z',
    items: ITEMS
  })
  if (res.statusCode !== 201) throw new Error(`setup: invoice ${res.statusCode} ${res.body}`)
  const id: string = res.json().invoice.id
  if (send) await as(token)('POST', `/invoices/${id}/send`)
  return id
}

beforeAll(async () => {
  app = await buildTestApp()

  const a = await createTestTenant(ADMIN_A, 'Alfa AB')
  const b = await createTestTenant(ADMIN_B, 'Beta AB')
  orgA = a.organization.id
  orgB = b.organization.id
  tokenA = (await loginAs(app, ADMIN_A, '198.51.100.200')).accessToken
  tokenB = (await loginAs(app, ADMIN_B, '198.51.100.201')).accessToken

  const provisioned = await as(tokenA)('POST', '/clients', { email: CUSTOMER, name: 'Kund hos Alfa' })
  customerOfA = await withUserId(provisioned.json().client)

  // One of each state, so every write below WOULD succeed for A's own admin:
  // a refusal can only come from the organization, never from the status.
  draftOfA = await createInvoice(tokenA, customerOfA.id, false)
  sentOfA = await createInvoice(tokenA, customerOfA.id, true)
})

afterAll(async () => {
  await cleanupOrganizations([orgA, orgB])
  await clearRateLimits()
})

/** Everything of A's that B's attempts could conceivably have changed. */
async function snapshotOfA() {
  return {
    invoices: await prisma.invoice.findMany({
      where: { organizationId: orgA },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        status: true,
        sentAt: true,
        reminderFeeOre: true,
        reminderSentAt: true,
        stripePaymentId: true,
        updatedAt: true
      }
    }),
    ledgerRows: await prisma.transaction.count({ where: { organizationId: orgA } }),
    clients: await prisma.client.findMany({
      where: { organizationId: orgA },
      orderBy: { id: 'asc' },
      select: { id: true, name: true, phone: true, address: true }
    }),
    series: await prisma.invoiceNumberSeries.findMany({ where: { organizationId: orgA } })
  }
}

/** A response with its request id removed — the one part that always differs. */
function comparable(res: LightMyRequestResponse) {
  const body = res.json()
  if (body?.error) delete body.error.requestId
  return { status: res.statusCode, body }
}

// ─────────────────────────────────────────────────────────────
// Every route that takes an id
// ─────────────────────────────────────────────────────────────

type IdRoute = {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  path: string
  /** What the id names — so the customer tests can pick the right one of B's. */
  names: 'client' | 'invoice'
  id: () => string
  payload?: unknown
  /**
   * Whether a customer's token gets through, not only staff's. Required in
   * every table, so each entry had to decide. A customer route also gets the
   * customer tests: another seller's id, and a draft. Not trusted — the
   * guard at the end checks every flag against the running app.
   */
  customer: boolean
}

const ID_ROUTES: IdRoute[] = [
  { method: 'GET', path: '/clients/{id}', names: 'client', id: () => customerOfA.id, customer: true },
  { method: 'PATCH', path: '/clients/{id}', names: 'client', id: () => customerOfA.id, payload: { name: 'Kapad AB' }, customer: false },
  { method: 'POST', path: '/clients/{id}/resend-invite', names: 'client', id: () => customerOfA.id, customer: false },
  { method: 'GET', path: '/invoices/{id}', names: 'invoice', id: () => sentOfA, customer: true },
  { method: 'GET', path: '/invoices/{id}/pdf', names: 'invoice', id: () => sentOfA, customer: true },
  { method: 'POST', path: '/invoices/{id}/send', names: 'invoice', id: () => draftOfA, customer: false },
  { method: 'POST', path: '/invoices/{id}/payment-link', names: 'invoice', id: () => sentOfA, customer: false },
  { method: 'POST', path: '/invoices/{id}/credit-note', names: 'invoice', id: () => sentOfA, customer: false },
  { method: 'POST', path: '/invoices/{id}/reminder', names: 'invoice', id: () => sentOfA, customer: false },
  { method: 'DELETE', path: '/invoices/{id}', names: 'invoice', id: () => draftOfA, customer: false }
]

const CUSTOMER_ROUTES = ID_ROUTES.filter((route) => route.customer)

describe('🏢 admin B on admin A\'s ids', () => {
  for (const route of ID_ROUTES) {
    test(`${route.method} ${route.path} — 404, identical to an id that never existed, and A is untouched`, async () => {
      const before = await snapshotOfA()
      const url = (id: string) => route.path.replace('{id}', id)

      const theirs = await as(tokenB)(route.method, url(route.id()), route.payload)
      const nobodys = await as(tokenB)(route.method, url(NEVER_EXISTED), route.payload)

      expect(theirs.statusCode).toBe(404)
      // Not just "also 404": the same body. Any difference — a word, a
      // field — would let B tell A's ids from random ones.
      expect(comparable(theirs)).toEqual(comparable(nobodys))
      expect(await snapshotOfA()).toEqual(before)
    })
  }

  test('…while A\'s own admin reaches the same ids (the table is not vacuous)', async () => {
    for (const route of ID_ROUTES.filter((r) => r.method === 'GET')) {
      const res = await as(tokenA)('GET', route.path.replace('{id}', route.id()))
      expect(res.statusCode).toBe(200)
    }
  })
})

// ─────────────────────────────────────────────────────────────
// Each write, on its own
// ─────────────────────────────────────────────────────────────
//
// The routes above load an invoice through a scoped read BEFORE writing, so
// they mostly prove the read. These call every write directly with the
// wrong organization: each must refuse by itself, so that a future caller
// that skips the read — a job, a script, a new route — is still safe.

describe('🏢 every scoped write refuses the wrong organization by itself', () => {
  const now = () => new Date()
  const WRITES: Array<[string, () => Promise<unknown>, unknown]> = [
    ['markSent', () => invoiceRepository.markSent(orgB, draftOfA), null],
    ['deleteDraftInvoice', () => invoiceRepository.deleteDraftInvoice(orgB, draftOfA), false],
    ['chargeReminderFee', () => invoiceRepository.chargeReminderFee(orgB, sentOfA, 6_000, now()), null],
    ['markReminderSent', () => invoiceRepository.markReminderSent(orgB, sentOfA, now()), false],
    [
      'attachCheckoutSession',
      // A's real current link and fees, so the organization is the only thing that can make it miss.
      async () =>
        invoiceRepository.attachCheckoutSession(
          orgB,
          sentOfA,
          'cs_kapad',
          await prisma.invoice.findUniqueOrThrow({
            where: { id: sentOfA },
            select: { stripePaymentId: true, lateFeeOre: true, reminderFeeOre: true }
          })
        ),
      false
    ],
    [
      'markPaid',
      () => invoiceRepository.markPaid(orgB, sentOfA, { stripePaymentId: 'pi_kapad', amountOre: 1 }),
      null
    ],
    [
      // The cancelling updateMany is the function's FIRST statement, so this
      // reaches it: without its organizationId the update cancels A's
      // invoice, the scoped read after it throws, and this test fails.
      'createCreditNote',
      () =>
        invoiceRepository.createCreditNote(orgB, {
          originalId: sentOfA,
          creditNoteNumber: '2026-9999',
          clientId: customerOfA.id,
          currency: 'SEK',
          issuedAt: now(),
          netTotalOre: -1,
          vatTotalOre: 0,
          grossTotalOre: -1,
          items: []
        }),
      null
    ],
    ['updateClient', () => clientRepository.updateClient(orgB, customerOfA.id, { name: 'Kapad AB' }), null]
  ]

  for (const [name, write, refused] of WRITES) {
    test(`${name}(B, A's id) → ${String(refused)}, and nothing of A's changes`, async () => {
      const before = await snapshotOfA()

      expect(await write()).toBe(refused)
      expect(await snapshotOfA()).toEqual(before)
    })
  }
})

// ─────────────────────────────────────────────────────────────
// Positive controls: A's own admin, on fresh rows of A's
// ─────────────────────────────────────────────────────────────

describe('…while A\'s own admin can do every one of those writes', () => {
  // Fresh rows per route: each write changes state, and the B-side tests
  // above must keep finding A's rows exactly as they were.
  const CONTROLS: Array<[string, 'PATCH' | 'POST' | 'DELETE', () => Promise<string>, number, unknown?]> = [
    ['PATCH /clients/{id}', 'PATCH', async () => customerOfA.id, 200, { phone: '070-0000000' }],
    ['POST /invoices/{id}/send', 'POST', () => createInvoice(tokenA, customerOfA.id, false), 200],
    ['POST /invoices/{id}/payment-link', 'POST', () => createInvoice(tokenA, customerOfA.id, true), 201],
    ['POST /invoices/{id}/credit-note', 'POST', () => createInvoice(tokenA, customerOfA.id, true), 201],
    ['POST /invoices/{id}/reminder', 'POST', () => createInvoice(tokenA, customerOfA.id, true), 200],
    ['DELETE /invoices/{id}', 'DELETE', () => createInvoice(tokenA, customerOfA.id, false), 204]
  ]

  for (const [label, method, make, status, payload] of CONTROLS) {
    test(`${label} → ${status}`, async () => {
      const id = await make()
      const path = label.split(' ')[1]!.replace('{id}', id)

      expect((await as(tokenA)(method, path, payload)).statusCode).toBe(status)
    })
  }
})

// ─────────────────────────────────────────────────────────────
// The database's own refusal
// ─────────────────────────────────────────────────────────────

describe('🗄️ the database refuses a credit note that credits another organization\'s invoice', () => {
  // The code never builds such a row; this is the floor under it if a future
  // path does. Each link between tenant rows is a composite key with
  // organizationId — this one since the phase-3 security checkpoint.
  let draftOfB: string
  let otherDraftOfB: string

  beforeAll(async () => {
    const clientOfB = (await as(tokenB)('POST', '/clients', {
      email: `iso-fk-${suffix}@kund.example.se`,
      name: 'Betas FK-kund'
    })).json().client.id
    draftOfB = await createInvoice(tokenB, clientOfB, false)
    otherDraftOfB = await createInvoice(tokenB, clientOfB, false)
  })

  const pointAt = (db: Pick<typeof prisma, 'invoice'>, target: string) =>
    db.invoice.update({ where: { id: draftOfB }, data: { creditsInvoiceId: target } })

  test('pointing B\'s row at A\'s invoice is a foreign-key violation', async () => {
    const error: unknown = await pointAt(prisma, sentOfA).then(() => null, (e: unknown) => e)

    expect(error).toMatchObject({ code: 'P2003' })
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: draftOfB } })).creditsInvoiceId).toBeNull()
  })

  test('…while the same link inside B is accepted (rolled back — the refusal is about the organization)', async () => {
    class RolledBack extends Error {}
    const outcome = await prisma
      .$transaction(async (tx) => {
        await pointAt(tx, otherDraftOfB)
        throw new RolledBack()
      })
      .catch((e: unknown) => e)

    expect(outcome).toBeInstanceOf(RolledBack)
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: draftOfB } })).creditsInvoiceId).toBeNull()
  })
})

describe('🗄️ the archive of issued documents is scoped like every tenant table', () => {
  // ADR 56's checklist for a tenant table, applied to IssuedDocument (round
  // 7): the scoped read misses across organizations, and the composite key
  // refuses a document filed under an organization that is not its
  // invoice's own — whoever builds the row.
  test('B\'s organization does not find A\'s stored document; A\'s does', async () => {
    expect(await issuedDocumentRepository.findIssuedDocument(orgA, sentOfA)).not.toBeNull()
    expect(await issuedDocumentRepository.findIssuedDocument(orgB, sentOfA)).toBeNull()
  })

  test('filing a document for A\'s invoice under B is a foreign-key violation', async () => {
    const bytes = new Uint8Array([37, 80, 68, 70])
    const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    // A fresh issued invoice of A with its stored document removed (a test
    // may; src/ cannot), so only the foreign key can refuse — with the
    // document in place, the unique key would refuse first.
    const fresh = await createInvoice(tokenA, customerOfA.id, true)
    await deleteIssuedDocuments({ invoiceId: fresh })

    const error: unknown = await issuedDocumentRepository
      .insertIssuedDocumentOnce(orgB, fresh, { sha256, pdf: bytes })
      .then(() => null, (e: unknown) => e)

    expect(error).toMatchObject({ code: 'P2003' })
    expect(await prisma.issuedDocument.count({ where: { invoiceId: fresh } })).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────
// A customer of A alone
// ─────────────────────────────────────────────────────────────

describe('🏢 a customer of A alone, on B\'s ids', () => {
  let onlyAToken: string
  let clientOfB: string
  let invoiceOfB: string

  beforeAll(async () => {
    const email = `iso-endast-a-${suffix}@kund.example.se`
    const record = await withUserId(
      (await as(tokenA)('POST', '/clients', { email, name: 'Bara Alfas kund' })).json().client
    )
    await setChosenPassword(record.userId, await testPasswordHash())
    onlyAToken = (await loginAs(app, email, '198.51.100.203')).accessToken

    clientOfB = (await as(tokenB)('POST', '/clients', {
      email: `iso-b-kund-${suffix}@kund.example.se`,
      name: 'Betas kund'
    })).json().client.id
    invoiceOfB = await createInvoice(tokenB, clientOfB, true)
  })

  for (const route of CUSTOMER_ROUTES) {
    test(`${route.method} ${route.path} — 404, identical to an id that never existed`, async () => {
      const id = route.names === 'client' ? clientOfB : invoiceOfB
      const url = (target: string) => route.path.replace('{id}', target)
      const theirs = await as(onlyAToken)(route.method, url(id), route.payload)
      const nobodys = await as(onlyAToken)(route.method, url(NEVER_EXISTED), route.payload)

      expect(theirs.statusCode).toBe(404)
      expect(comparable(theirs)).toEqual(comparable(nobodys))
    })
  }
})

// ─────────────────────────────────────────────────────────────
// Lists and creation
// ─────────────────────────────────────────────────────────────

describe('🏢 lists contain only the caller\'s organization', () => {
  test('GET /invoices', async () => {
    const theirInvoice = await createInvoice(tokenB, (await as(tokenB)('POST', '/clients', {
      email: `iso-egen-${suffix}@kund.example.se`,
      name: 'Betas egen kund'
    })).json().client.id, false)

    const res = await as(tokenB)('GET', '/invoices?limit=100')
    const ids = res.json().invoices.map((i: { id: string }) => i.id)

    expect(ids).toContain(theirInvoice)
    expect(ids).not.toContain(sentOfA)
    expect(ids).not.toContain(draftOfA)
    expect(res.json().invoices.every((i: { seller: { id: string } }) => i.seller.id === orgB)).toBe(true)
  })

  test('GET /invoices filtered by A\'s client id is simply empty — not refused', async () => {
    // Refusing would confirm the id is real. Empty says nothing.
    const res = await as(tokenB)('GET', `/invoices?clientId=${customerOfA.id}`)

    expect(res.statusCode).toBe(200)
    expect(res.json().pagination.total).toBe(0)
  })

  test('GET /clients', async () => {
    const res = await as(tokenB)('GET', '/clients?limit=100')
    const ids = res.json().clients.map((c: { id: string }) => c.id)

    expect(ids).not.toContain(customerOfA.id)
  })
})

describe('🏢 POST /invoices with A\'s client id', () => {
  test('404 like a client that never existed, and no number is spent in either series', async () => {
    const year = stockholmYear()
    const seriesA = await peekLastNumber(orgA, year)
    const seriesB = await peekLastNumber(orgB, year)

    const body = (clientId: string) => ({ clientId, dueDate: '2026-12-31T00:00:00.000Z', items: ITEMS })
    const theirs = await as(tokenB)('POST', '/invoices', body(customerOfA.id))
    const nobodys = await as(tokenB)('POST', '/invoices', body(NEVER_EXISTED))

    expect(theirs.statusCode).toBe(404)
    expect(comparable(theirs)).toEqual(comparable(nobodys))
    // The client is checked BEFORE a number is allocated. A number burned on
    // a refused invoice is a gap in B's series that B would have to explain.
    expect(await peekLastNumber(orgB, year)).toBe(seriesB)
    expect(await peekLastNumber(orgA, year)).toBe(seriesA)
  })
})

// ─────────────────────────────────────────────────────────────
// One customer, two sellers
// ─────────────────────────────────────────────────────────────

describe('🏢 a customer who buys from both A and B', () => {
  let customerOfB: string
  let invoiceFromB: string
  let customerToken: string

  test('B adding A\'s customer looks exactly like adding a brand-new one', async () => {
    // The customer accepted A's invite: the same call redemption makes.
    await setChosenPassword(customerOfA.userId, await testPasswordHash())
    const before = await snapshotOfA()

    const fresh = await as(tokenB)('POST', '/clients', {
      email: `iso-ny-${suffix}@kund.example.se`,
      name: 'Helt ny kund'
    })
    const existing = await as(tokenB)('POST', '/clients', { email: CUSTOMER, name: 'Kund hos Beta' })

    // Same status, same fields. The old design answered 409 here — telling
    // B that the address was someone else's customer, and letting B block A
    // from adding it by getting there first.
    expect(existing.statusCode).toBe(201)
    expect(fresh.statusCode).toBe(201)
    expect(Object.keys(existing.json().client).sort()).toEqual(Object.keys(fresh.json().client).sort())
    expect(existing.json().client).not.toHaveProperty('userId')

    customerOfB = existing.json().client.id
    // A's records are exactly as they were.
    expect(await snapshotOfA()).toEqual(before)
  })

  test('one login, two customer records — and an email, not a second invite', async () => {
    const records = await prisma.client.findMany({
      where: { userId: customerOfA.userId },
      select: { organizationId: true }
    })
    expect(records.map((r) => r.organizationId).sort()).toEqual([orgA, orgB].sort())

    const emails = await prisma.emailLog.findMany({
      where: { userId: customerOfA.userId },
      select: { type: true }
    })
    // INVITE from A (the first provisioning); CUSTOMER_ADDED from B — the
    // login is active. A second invite here would let any seller push "set
    // a new password" links at someone else's customer, and void a reset
    // link the customer asked for themselves.
    expect(emails.map((e) => e.type).sort()).toEqual(['CUSTOMER_ADDED', 'INVITE'])
  })

  test('the portal shows both sellers\' invoices, each naming its seller', async () => {
    invoiceFromB = await createInvoice(tokenB, customerOfB, true)

    customerToken = (await loginAs(app, CUSTOMER, '198.51.100.202')).accessToken

    const res = await as(customerToken)('GET', '/invoices?limit=100')
    const sellers = new Map(
      res.json().invoices.map((i: { id: string; seller: { name: string } }) => [i.id, i.seller.name])
    )

    expect(sellers.get(sentOfA)).toBe('Alfa AB')
    expect(sellers.get(invoiceFromB)).toBe('Beta AB')
    // Nothing that is not addressed to one of this login's own records.
    const own = new Set([customerOfA.id, customerOfB])
    expect(res.json().invoices.every((i: { clientId: string }) => own.has(i.clientId))).toBe(true)
  })

  test('…and both records, at GET /clients/me', async () => {
    const res = await as(customerToken)('GET', '/clients/me')
    const sellers = res.json().clients.map((c: { seller: { name: string } }) => c.seller.name).sort()

    expect(sellers).toEqual(['Alfa AB', 'Beta AB'])
  })

  test('…but not B\'s invoices to anyone else', async () => {
    const someoneElses = await createInvoice(
      tokenB,
      (await as(tokenB)('POST', '/clients', {
        email: `iso-annan-${suffix}@kund.example.se`,
        name: 'Annan kund hos Beta'
      })).json().client.id,
      true
    )

    expect((await as(customerToken)('GET', `/invoices/${invoiceFromB}`)).statusCode).toBe(200)
    expect((await as(customerToken)('GET', `/invoices/${someoneElses}`)).statusCode).toBe(404)
  })

  test('B adding a STAFF address: the same 201, and the staff login is untouched', async () => {
    const res = await as(tokenB)('POST', '/clients', { email: ADMIN_A, name: 'Alfas admin som kund' })

    expect(res.statusCode).toBe(201)
    expect(res.json().client).not.toHaveProperty('userId')

    const adminA = await prisma.user.findUniqueOrThrow({
      where: { email: ADMIN_A },
      select: { id: true, role: true, organizationId: true }
    })
    expect(adminA.role).toBe('ADMIN')
    expect(adminA.organizationId).toBe(orgA)
    // Exactly one email, as in every other branch, so response time cannot
    // tell the branches apart — without a portal link, since one login has
    // one role and this one cannot open the customer portal.
    const emails = await prisma.emailLog.findMany({ where: { userId: adminA.id }, select: { type: true } })
    expect(emails.map((e) => e.type)).toEqual(['CUSTOMER_ADDED'])
  })

  test('🔒 B\'s own audit trail is the same whatever the address already was', async () => {
    // Phase 3 lets an admin read their organization's audit log. If adding a
    // brand-new address left a different trail there than adding someone
    // else's customer or staff, the identical 201 would be for nothing.
    const trailOf = async (email: string) => {
      const res = await as(tokenB)('POST', '/clients', { email, name: 'Spårkund' })
      expect(res.statusCode).toBe(201)
      const rows = await prisma.auditLog.findMany({
        where: {
          organizationId: orgB,
          OR: [{ resourceId: res.json().client.id }, { email }]
        },
        select: { action: true }
      })
      return rows.map((r) => r.action).sort()
    }

    const brandNew = await trailOf(`iso-spar-${suffix}@kund.example.se`)

    // Another seller's customer who never accepted their invite (pending)…
    const pending = `iso-spar-a-${suffix}@kund.example.se`
    await as(tokenA)('POST', '/clients', { email: pending, name: 'Alfas kund' })
    const pendingTrail = await trailOf(pending)

    // …and one who did (active).
    const active = `iso-spar-aktiv-${suffix}@kund.example.se`
    const activeRecord = await withUserId(
      (await as(tokenA)('POST', '/clients', { email: active, name: 'Alfas aktiva kund' })).json().client
    )
    await setChosenPassword(activeRecord.userId, await testPasswordHash())
    const activeTrail = await trailOf(active)

    expect(pendingTrail).toEqual(brandNew)
    expect(activeTrail).toEqual(brandNew)
    expect(brandNew).toEqual(['CLIENT_CREATED'])
  })
})

describe('🏢 a customer who never accepted the first seller\'s invite', () => {
  test('an expired invite, then a second seller adds them: a fresh invite, not "log in as usual"', async () => {
    const PENDING = `iso-vantar-${suffix}@kund.example.se`
    const first = await as(tokenA)('POST', '/clients', { email: PENDING, name: 'Väntande hos Alfa' })
    const login = await withUserId(first.json().client)

    // A's invite goes unanswered until it expires.
    await prisma.passwordToken.updateMany({
      where: { userId: login.userId },
      data: { expiresAt: new Date(Date.now() - 60_000) }
    })
    const earlier = (await prisma.passwordToken.findMany({ where: { userId: login.userId } })).map((t) => t.id)

    const second = await as(tokenB)('POST', '/clients', { email: PENDING, name: 'Väntande hos Beta' })

    // The admin sees the same 201 as always…
    expect(second.statusCode).toBe(201)
    expect(Object.keys(second.json().client).sort()).toEqual(['email', 'id', 'name'])

    // …the person gets a new, working invite — exactly one, since issuing it
    // voided every earlier link…
    const working = await prisma.passwordToken.findMany({
      where: { userId: login.userId, type: 'INVITE', usedAt: null, expiresAt: { gt: new Date() } }
    })
    expect(working).toHaveLength(1)
    expect(earlier).not.toContain(working[0]!.id)

    // …and no "log in with your usual password": they never chose one.
    const emails = await prisma.emailLog.findMany({ where: { userId: login.userId }, select: { type: true } })
    expect(emails.map((e) => e.type)).toEqual(['INVITE', 'INVITE'])

    // Still pending until they redeem it.
    const user = await prisma.user.findUniqueOrThrow({ where: { id: login.userId } })
    expect(user.passwordSetAt).toBeNull()
  })
})

// ═════════════════════════════════════════════════════════════
// Part 2 (phase 3): the aggregates
// ═════════════════════════════════════════════════════════════
//
// An aggregate names no row, so no "is this row mine?" check ever runs: an
// unscoped SUM is every company's money on one admin's screen. Each route
// is read as B, then A does business, then it is read as B again — if B's
// answer moved, A's rows are in it. The same reads as A must move, or the
// test would pass by measuring nothing.

const YEAR = stockholmYear()

type AggregateRoute = {
  path: string
  /** Fixed parameters, so two reads seconds apart are comparable. */
  url: string
  /** What is compared: the answer, minus anything stamped per request. */
  view: (res: LightMyRequestResponse) => unknown
  /** See IdRoute.customer. */
  customer: boolean
}

const AGGREGATES: AggregateRoute[] = [
  { path: '/dashboard', url: '/dashboard', view: (res) => res.json().dashboard, customer: false },
  {
    path: '/reports/aging',
    url: '/reports/aging?asOf=2027-06-30T00:00:00.000Z',
    view: (res) => res.json().report,
    customer: false
  },
  {
    path: '/reports/vat',
    url: `/reports/vat?from=${YEAR}-01-01T00:00:00.000Z&to=${YEAR + 1}-01-01T00:00:00.000Z`,
    view: (res) => res.json().report,
    customer: false
  },
  {
    path: '/reports/sie',
    url: `/reports/sie?year=${YEAR}`,
    // #GEN is the generation date — the one line that may differ by itself.
    view: (res) => res.rawPayload.toString('latin1').replace(/^#GEN .*$/m, ''),
    customer: false
  },
  { path: '/audit-log', url: '/audit-log?limit=100', view: (res) => res.json(), customer: false }
]

/**
 * A does a bit of everything the aggregates count: an open receivable, an
 * overdue one, a payment, VAT, ledger rows, audit rows. Each kind matters —
 * without the overdue invoice, an unscoped "overdue" figure went unnoticed.
 */
async function aDoesBusiness() {
  await createInvoice(tokenA, customerOfA.id, true)
  const late = await createInvoice(tokenA, customerOfA.id, true)
  // What the nightly job does at the due date. Set directly: that job runs
  // across every organization, and this file must not touch anyone else's.
  await prisma.invoice.update({ where: { id: late }, data: { status: 'OVERDUE' } })
  const paid = await createInvoice(tokenA, customerOfA.id, true)
  const { grossTotalOre } = await prisma.invoice.findUniqueOrThrow({ where: { id: paid } })
  await invoiceRepository.markPaid(orgA, paid, { stripePaymentId: `pi_iso_${paid}`, amountOre: grossTotalOre })
}

describe('🏢 aggregates: A\'s business never moves B\'s figures', () => {
  for (const route of AGGREGATES) {
    test(`GET ${route.path}`, async () => {
      const read = async (token: string) => {
        const res = await as(token)('GET', route.url)
        expect(res.statusCode).toBe(200)
        return route.view(res)
      }

      const beforeB = await read(tokenB)
      const beforeA = await read(tokenA)
      await aDoesBusiness()

      expect(await read(tokenB)).toEqual(beforeB)
      // Not vacuous: the same activity is right there in A's own figures.
      expect(await read(tokenA)).not.toEqual(beforeA)
    })
  }
})

describe('🏢 aggregates: every row in B\'s answer is B\'s', () => {
  test('the dashboard\'s top debtors and the aging rows are B\'s own customers', async () => {
    const clientsOfB = new Set(
      (await prisma.client.findMany({ where: { organizationId: orgB }, select: { id: true } })).map((c) => c.id)
    )
    const top = (await as(tokenB)('GET', '/dashboard')).json().dashboard.topClients
    const aging = (await as(tokenB)('GET', AGGREGATES[1]!.url)).json().report.rows

    expect(top.length).toBeGreaterThan(0)
    expect(aging.length).toBeGreaterThan(0)
    for (const row of [...top, ...aging]) expect(clientsOfB.has(row.clientId)).toBe(true)
  })

  test('the VAT report counts B\'s issued documents and no others', async () => {
    const report = (await as(tokenB)('GET', AGGREGATES[2]!.url)).json().report
    const issuedByB = await prisma.invoice.count({
      where: {
        organizationId: orgB,
        status: { not: 'DRAFT' },
        sentAt: { gte: new Date(`${YEAR}-01-01T00:00:00.000Z`), lt: new Date(`${YEAR + 1}-01-01T00:00:00.000Z`) }
      }
    })

    expect(issuedByB).toBeGreaterThan(0)
    expect(report.documentCount).toBe(issuedByB)
  })

  test('the SIE file names B in #FNAMN and #ORGNR, and has one verification per B ledger row', async () => {
    const organization = await prisma.organization.findUniqueOrThrow({ where: { id: orgB } })
    const text = (await as(tokenB)('GET', `/reports/sie?year=${YEAR}`)).rawPayload.toString('latin1')

    expect(text).toContain(`#FNAMN "${organization.name}"`)
    expect(text).toContain(`#ORGNR ${organization.orgNumber}`)
    expect(text).not.toContain('Alfa AB')

    // B's ledger so far is invoices created, nothing paid or credited, and
    // each of those becomes exactly one verification.
    const ledgerOfB = await prisma.transaction.count({ where: { organizationId: orgB } })
    expect(text.split('#VER ').length - 1).toBe(ledgerOfB)
  })

  test('every audit entry B sees is filed under B', async () => {
    const entries: Array<{ id: string }> = (await as(tokenB)('GET', '/audit-log?limit=100')).json().entries
    const filed = await prisma.auditLog.findMany({
      where: { id: { in: entries.map((e) => e.id) } },
      select: { organizationId: true }
    })

    expect(entries.length).toBeGreaterThan(0)
    expect(filed).toHaveLength(entries.length)
    expect(filed.every((row) => row.organizationId === orgB)).toBe(true)
  })

  test('B filtering the audit log by A\'s admin or A\'s invoice finds nothing — not refused', async () => {
    const adminA = await prisma.user.findUniqueOrThrow({ where: { email: ADMIN_A }, select: { id: true } })

    for (const query of [`userId=${adminA.id}`, `resourceId=${sentOfA}`]) {
      const res = await as(tokenB)('GET', `/audit-log?${query}`)
      expect(res.statusCode).toBe(200)
      expect(res.json().pagination.total).toBe(0)
    }
  })
})

// ─────────────────────────────────────────────────────────────
// The audit view filters on organizationId, and only on it
// ─────────────────────────────────────────────────────────────

describe('🔒 an invite never appears in the admin\'s audit view', () => {
  // INVITE_SENT is filed under no organization — it concerns a login, which
  // belongs to none — but it carries the inviting admin's userId. A view
  // that selected "rows by my staff" would show it for a brand-new address
  // and not for another seller's customer: the identical 201 of POST
  // /clients, undone by the audit log (ADR 56).

  test('not in the plain view, nor filtered by action, by the admin\'s own id, or by the login', async () => {
    const email = `iso-inbjuden-${suffix}@kund.example.se`
    expect((await as(tokenA)('POST', '/clients', { email, name: 'Inbjuden kund' })).statusCode).toBe(201)

    const adminA = await prisma.user.findUniqueOrThrow({ where: { email: ADMIN_A }, select: { id: true } })
    const login = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
    // The row exists, with A's admin as the actor — or this test proves nothing.
    const invite = await prisma.auditLog.findFirst({
      where: { action: 'INVITE_SENT', userId: adminA.id, resourceId: login.id }
    })
    expect(invite).not.toBeNull()
    expect(invite!.organizationId).toBeNull()

    for (const query of ['', 'action=INVITE_SENT', `userId=${adminA.id}`, `resourceId=${login.id}`]) {
      const res = await as(tokenA)('GET', `/audit-log?limit=100&${query}`)
      expect(res.statusCode).toBe(200)
      expect(res.json().entries.map((e: { action: string }) => e.action)).not.toContain('INVITE_SENT')
      expect(res.json().entries.map((e: { id: string }) => e.id)).not.toContain(invite!.id)
    }
  })

  test('🔑 adding a brand-new address and another seller\'s customer leave the same trail in the view', async () => {
    const newEntries = async (email: string) => {
      const before = (await as(tokenA)('GET', '/audit-log?limit=100')).json()
      expect((await as(tokenA)('POST', '/clients', { email, name: 'Spårkund' })).statusCode).toBe(201)
      const after = (await as(tokenA)('GET', '/audit-log?limit=100')).json()
      const seen = new Set(before.entries.map((e: { id: string }) => e.id))
      return {
        count: after.pagination.total - before.pagination.total,
        actions: after.entries
          .filter((e: { id: string }) => !seen.has(e.id))
          .map((e: { action: string; resource: string }) => `${e.action} ${e.resource}`)
      }
    }

    const ofB = `iso-spar-b-${suffix}@kund.example.se`
    await as(tokenB)('POST', '/clients', { email: ofB, name: 'Betas kund' })

    const brandNew = await newEntries(`iso-spar-ny-${suffix}@kund.example.se`)
    const existing = await newEntries(ofB)

    expect(existing).toEqual(brandNew)
    expect(brandNew).toEqual({ count: 1, actions: ['CLIENT_CREATED Client'] })
  })
})

// ─────────────────────────────────────────────────────────────
// Drafts are the seller's business only
// ─────────────────────────────────────────────────────────────

describe('🏢 a customer never sees its seller\'s drafts', () => {
  let customerToken: string
  let draft: string
  let issued: string

  beforeAll(async () => {
    const email = `iso-utkast-${suffix}@kund.example.se`
    const record = await withUserId(
      (await as(tokenA)('POST', '/clients', { email, name: 'Utkastets kund' })).json().client
    )
    await setChosenPassword(record.userId, await testPasswordHash())
    customerToken = (await loginAs(app, email, '198.51.100.204')).accessToken

    draft = await createInvoice(tokenA, record.id, false)
    issued = await createInvoice(tokenA, record.id, true)
  })

  // Every invoice route a customer can reach — the table above decides, and
  // its truth is checked, so a new one is covered here without a new line.
  for (const route of CUSTOMER_ROUTES.filter((r) => r.names === 'invoice')) {
    test(`${route.method} ${route.path} on a draft — 404, identical to an id that never existed`, async () => {
      const url = (target: string) => route.path.replace('{id}', target)
      const theDraft = await as(customerToken)(route.method, url(draft), route.payload)
      const nobodys = await as(customerToken)(route.method, url(NEVER_EXISTED), route.payload)

      expect(theDraft.statusCode).toBe(404)
      expect(comparable(theDraft)).toEqual(comparable(nobodys))
    })
  }

  test('the list and its total leave the draft out — even when asked for drafts', async () => {
    const all = (await as(customerToken)('GET', '/invoices?limit=100')).json()
    expect(all.invoices.map((i: { id: string }) => i.id)).toEqual([issued])
    expect(all.pagination.total).toBe(1)

    // A status filter from the query string must not override the rule.
    const asked = (await as(customerToken)('GET', '/invoices?status=DRAFT')).json()
    expect(asked.invoices).toEqual([])
    expect(asked.pagination.total).toBe(0)
  })

  test('…while the seller sees it, and the customer does the moment it is sent', async () => {
    expect((await as(tokenA)('GET', `/invoices/${draft}`)).statusCode).toBe(200)

    await as(tokenA)('POST', `/invoices/${draft}/send`)
    expect((await as(customerToken)('GET', `/invoices/${draft}`)).statusCode).toBe(200)
  })
})

// ─────────────────────────────────────────────────────────────
// The guard: no route without a cross-tenant test
// ─────────────────────────────────────────────────────────────
//
// Every route Fastify registered must be in one of the tables that drive
// the tests above, or listed below with the reason it holds no tenant
// data. A new route fails CI here until someone writes its isolation test
// — or writes down, for a reviewer to judge, why it needs none.

/**
 * An entry in the two hand-written tables. `customer` as in IdRoute: required,
 * so every entry had to decide, and checked against the app by the guard.
 */
type Listed = { why: string; customer: boolean }

/** Covered by a named test in this file rather than by one of the tables. */
const COVERED_BY_NAMED_TESTS: Record<string, Listed> = {
  'GET /invoices': { why: "lists contain only the caller's organization; a customer never sees a draft", customer: true },
  'GET /clients': { why: "lists contain only the caller's organization", customer: false },
  'POST /invoices': { why: "POST /invoices with A's client id", customer: false },
  'POST /clients': { why: "B adding A's customer looks exactly like adding a brand-new one", customer: false },
  'GET /clients/me': { why: 'a customer who buys from both A and B — both records, nothing else', customer: true },
  'GET /organization': { why: "no id: the organization in the caller's token (seller.test.ts)", customer: false },
  'PATCH /organization': { why: "B's PATCH changes B only, an id in the body is ignored (seller.test.ts)", customer: false }
}

/**
 * Routes that hold no tenant data, or answer only about the caller. A public
 * route is `customer: true` too — nobody is turned away from it.
 */
const NOT_TENANT_DATA: Record<string, Listed> = {
  'GET /health': { why: 'liveness: no data at all', customer: true },
  'GET /health/ready': { why: 'readiness: pings the database, returns no rows', customer: true },
  'POST /auth/login': { why: 'proves who the caller is; the org claim is read from the DB (auth.test.ts)', customer: true },
  'POST /auth/refresh': { why: "the caller's own session; org re-read from the DB (auth.test.ts)", customer: true },
  'POST /auth/logout': { why: "revokes the caller's own session", customer: true },
  'POST /auth/set-password': { why: 'redeems a token the caller holds; no organization is involved', customer: true },
  'GET /auth/me': { why: "the caller's own profile", customer: true },
  'GET /docs': { why: 'the static API reference', customer: true },
  'GET /docs/openapi.json': { why: 'the static API reference', customer: true },
  'POST /webhooks/stripe': {
    why: 'deliberately cross-tenant: learns the org from the invoice and refuses a session from another (payments.test.ts)',
    customer: true
  },
  'GET /demo': { why: 'DEMO_MODE only: the public demo logins', customer: true }
}

/** Registered only under a flag, so may be absent from the test app. */
const CONDITIONAL = new Set(['GET /demo'])

function guarded(): Set<string> {
  return new Set([
    ...ID_ROUTES.map((r) => `${r.method} ${r.path}`),
    ...AGGREGATES.map((r) => `GET ${r.path}`),
    ...Object.keys(COVERED_BY_NAMED_TESTS),
    ...Object.keys(NOT_TENANT_DATA)
  ])
}

function unguarded(routes: Set<string>): string[] {
  const known = guarded()
  return [...routes].filter((route) => !known.has(route)).sort()
}

/** Every table's customer flag, by "METHOD /path". */
function customerFlags(): Map<string, boolean> {
  return new Map([
    ...ID_ROUTES.map((r) => [`${r.method} ${r.path}`, r.customer] as const),
    ...AGGREGATES.map((r) => [`GET ${r.path}`, r.customer] as const),
    ...Object.entries(COVERED_BY_NAMED_TESTS).map(([route, e]) => [route, e.customer] as const),
    ...Object.entries(NOT_TENANT_DATA).map(([route, e]) => [route, e.customer] as const)
  ])
}

/**
 * Tenant data a customer reaches without naming an id — a list, a summary.
 * No id means no "another seller's id" to try; what is tested instead is
 * that the answer does not move when another seller does business or when
 * the customer's own seller writes a draft.
 */
const CUSTOMER_COLLECTIONS: string[] = [
  ...Object.entries(COVERED_BY_NAMED_TESTS).filter(([, e]) => e.customer).map(([route]) => route),
  ...AGGREGATES.filter((r) => r.customer).map((r) => `GET ${r.path}`)
]

describe('🔑 the guard: every route has a cross-tenant test, or a reason it needs none', () => {
  test('no registered route is missing', () => {
    expect(unguarded(registeredRoutes(app))).toEqual([])
  })

  test('no entry names a route that does not exist', () => {
    const registered = registeredRoutes(app)
    const stale = [...guarded()].filter((route) => !registered.has(route) && !CONDITIONAL.has(route))
    expect(stale).toEqual([])
  })

  test('🔑 every flag tells the truth: a customer\'s token reaches exactly the routes marked customer', async () => {
    // All registered routes, not only the id routes: a new customer route
    // without an id (a summary, say) must not slip past the customer tests.
    // A staff-only route turns a customer away (403) before it reads the
    // input; everything else — 200, 400, 401, 404 — got past that point.
    const email = `iso-vakt-${suffix}@kund.example.se`
    const record = await withUserId((await as(tokenA)('POST', '/clients', { email, name: 'Vaktens kund' })).json().client)
    await setChosenPassword(record.userId, await testPasswordHash())
    const token = (await loginAs(app, email, '198.51.100.205')).accessToken

    const flags = customerFlags()
    // Logout really revokes this token, so it goes last.
    const routes = [...registeredRoutes(app)].sort(
      (a, b) => Number(a === 'POST /auth/logout') - Number(b === 'POST /auth/logout') || a.localeCompare(b)
    )
    const answers: string[] = []
    for (const route of routes) {
      const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PATCH' | 'DELETE', string]
      const res = await as(token)(method, path.replace(/\{[^}]+\}/g, NEVER_EXISTED), method === 'GET' ? undefined : {})
      answers.push(`${route} → ${res.statusCode === 403 ? 'staff only' : 'customer reaches'}`)
    }

    expect(answers).toEqual(routes.map((route) => `${route} → ${flags.get(route) ? 'customer reaches' : 'staff only'}`))
  })

  test('a customer reaches tenant data without an id only by GET — a write needs its own test', () => {
    // The generated test below only reads. A customer route that changes
    // something would pass it while doing who knows what; list it here only
    // once it has an isolation test of its own.
    expect(CUSTOMER_COLLECTIONS.filter((route) => !route.startsWith('GET '))).toEqual([])
    expect(CUSTOMER_COLLECTIONS).toEqual(['GET /invoices', 'GET /clients/me'])
  })

  test('it would catch a new route (the guard is not vacuous)', () => {
    const withNewRoute = new Set([...registeredRoutes(app), 'GET /reports/ny-rapport'])
    expect(unguarded(withNewRoute)).toEqual(['GET /reports/ny-rapport'])
    // The parser sees the routes, too: an empty set would pass everything.
    expect(registeredRoutes(app).has('POST /auth/set-password')).toBe(true)
    expect(registeredRoutes(app).size).toBeGreaterThan(20)
  })
})

describe('🏢 every customer route without an id: another seller\'s business, or a draft, does not move it', () => {
  let customerToken: string
  let record: { id: string; userId: string }
  let clientOfB: string

  beforeAll(async () => {
    const email = `iso-samling-${suffix}@kund.example.se`
    record = await withUserId((await as(tokenA)('POST', '/clients', { email, name: 'Samlingens kund' })).json().client)
    await setChosenPassword(record.userId, await testPasswordHash())
    customerToken = (await loginAs(app, email, '198.51.100.206')).accessToken
    clientOfB = (await as(tokenB)('POST', '/clients', { email: `iso-samling-b-${suffix}@kund.example.se`, name: 'Betas samlingskund' })).json().client.id
    // Something of its own to see, or an empty answer would pass trivially.
    await createInvoice(tokenA, record.id, true)
  })

  for (const route of CUSTOMER_COLLECTIONS) {
    test(route, async () => {
      const path = route.split(' ')[1]!
      const read = async () => {
        const res = await as(customerToken)('GET', path)
        expect(res.statusCode).toBe(200)
        return res.json()
      }

      const before = await read()
      await createInvoice(tokenB, clientOfB, true) // another seller does business
      await createInvoice(tokenA, record.id, false) // its own seller drafts one for it

      expect(await read()).toEqual(before)
    })
  }
})
