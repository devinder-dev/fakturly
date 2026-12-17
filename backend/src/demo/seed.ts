// demo/seed.ts — builds the showcase dataset, from nothing.
//
// THIS FILE BREAKS A RULE ON PURPOSE, AND IT IS THE ONLY FILE ALLOWED TO.
//
// Everywhere else, ledger and audit rows are never deleted. Here they are
// wiped wholesale, because the demo database is not a record of anything —
// it is a stage set, rebuilt every night so that strangers can click around,
// send invoices, and break things without consequence.
//
// Four properties keep that safe:
//
//   1. It refuses to run in production unless DEMO_MODE is explicitly on.
//   2. It refuses while any organization exists that the demo did not seed
//      (guard.ts) — everywhere, by default (round 10). A real tenant on a
//      DEMO_MODE deployment, or a `seed:demo` a developer points at a
//      shared database, would otherwise wipe a real company. Outside
//      production only, a developer may opt out explicitly.
//   3. It deletes EVERYTHING or nothing. There is no "delete this invoice"
//      entry point here that a future feature could quietly reuse.
//   4. It lives in its own folder, not in services/ or repositories/, so
//      nothing in the layered architecture can import it by accident.
//
// It deletes, but it never EDITS history: every ledger row is created with
// its date. The services take the moment as a parameter that no route
// passes (sentAt, paidAt, issuedAt, the overdue job's `now`), and the story
// passes its own. An earlier version created rows dated today and then
// moved them into the past with transaction.updateMany — the one thing the
// ledger's rules forbid, in the file most likely to be copied.
//
// The data itself is produced by the REAL code paths wherever one exists:
// invoices go through invoice.service, payments through the same repository
// function the Stripe webhook uses, and overdue interest comes from running
// the actual nightly job against a date.
//
// TWO companies, so the demo shows what multi-tenancy is for: each admin
// sees only its own company, and the showcase customer buys from both and
// sees both sellers in one portal.

import { env, isProduction } from '../lib/env.ts'
import { prisma } from '../lib/prisma.ts'
import { redis } from '../lib/redis.ts'
import { VatRate } from '../lib/money.ts'
import { hashPassword, generateTemporaryPassword } from '../services/password.service.ts'
import * as invoiceService from '../services/invoice.service.ts'
import * as invoiceRepository from '../repositories/invoice.repository.ts'
import * as clientRepository from '../repositories/client.repository.ts'
import * as organizationService from '../services/organization.service.ts'
import { createOrganizationSchema } from '../validators/organization.validator.ts'
import { runOverdueCheck } from '../services/overdue.service.ts'
import { REMINDER_FEE_ORE } from '../lib/money.ts'
import { DEMO_ORG_NUMBER, DEMO_ORG_NUMBERS, mayWipeUnknownOrganizations } from './guard.ts'

export { DEMO_ORG_NUMBERS }

// ─────────────────────────────────────────────────────────────
// The companies and the accounts a visitor may log in with
// ─────────────────────────────────────────────────────────────

const FAKTURLY_DEMO = 'Fakturly Demo AB'
const BERGSTROM = 'Bergström Konsult AB'

/**
 * Public by design. These are printed on the landing page.
 *
 * They still satisfy the real password policy (12+ characters) because the
 * login path does not know it is a demo — the same Argon2id verify and the
 * same rate limiter run. A weaker policy for demo accounts would mean a
 * special case in code that is meant to have none.
 *
 * Staff carry the name of their company: two admins, two companies, and a
 * visitor must see which is which before signing in. The customer belongs to
 * no company (ADR 56) — it buys from both.
 */
export const DEMO_ACCOUNTS = {
  admin: {
    email: 'admin@demo.fakturly.se',
    password: 'demo-admin-fakturly-2026',
    label: `Administratör — ${FAKTURLY_DEMO}`,
    organization: FAKTURLY_DEMO
  },
  client: {
    email: 'kund@demo.fakturly.se',
    password: 'demo-kund-fakturly-2026',
    label: 'Kund — Nordström Bygg AB'
  },
  otherAdmin: {
    email: 'bergstrom@demo.fakturly.se',
    password: 'demo-bergstrom-fakturly-2026',
    label: `Administratör — ${BERGSTROM}`,
    organization: BERGSTROM
  }
} as const

// ─────────────────────────────────────────────────────────────
// The story
// ─────────────────────────────────────────────────────────────

type DemoClient = {
  name: string
  email: string
  phone: string
  address: string
  /** Only the showcase client gets a known password; the rest are scenery. */
  password?: string
}

type Line = { description: string; quantity: number; unitPriceOre: number; vatRate: number }

/**
 * One invoice's life, described rather than scripted.
 *
 * `daysAgo` is when it was issued. `outcome` decides what happened next; the
 * seed turns each into the same calls a real admin and the real scheduler
 * would have made, on the day they would have made them.
 */
type Scenario = {
  client: number
  daysAgo: number
  /** Payment terms. 30 is the Swedish default. */
  termsDays?: number
  items: Line[]
  outcome:
    | { kind: 'draft' }
    | { kind: 'unpaid' }
    /** Unpaid, and a reminder with the statutory fee was sent. */
    | { kind: 'reminded'; daysAfterIssue: number }
    | { kind: 'paid'; daysAfterIssue: number }
    /** Sent, then cancelled by a credit note — a wrong amount, say. */
    | { kind: 'credited'; daysAfterIssue: number }
}

type DemoOrganization = {
  /** Through the real validator, like an operator's `org:create`. */
  details: { name: string; orgNumber: string; vatNumber: string; address: string; email: string }
  /**
   * Invalid ON PURPOSE (owner, 2026-10-04): its check digit is wrong, so the
   * demo PDFs, which anyone can download, show a bankgiro nobody can pay —
   * no visitor's money can reach a real account. The validator refuses it,
   * so it is written past the schema; a PATCH could never set it.
   */
  bankgiro: string
  admin: { email: string; password: string }
  clients: DemoClient[]
  scenarios: Scenario[]
}

const kr = (kronor: number) => kronor * 100

// The scenery clients use example.se addresses: a reserved domain, so a
// demo visitor who presses "skicka påminnelse" can never reach a real
// mailbox even if a mail provider were wired up (it is not, in demo mode).
const NORDSTROM: DemoClient = {
  name: 'Nordström Bygg AB',
  email: DEMO_ACCOUNTS.client.email,
  password: DEMO_ACCOUNTS.client.password,
  phone: '08-123 456 78',
  address: 'Industrivägen 14, 141 45 Huddinge'
}

/**
 * The first company: eight months of history, every kind of outcome. It is
 * seeded FIRST because its story runs the overdue job on past dates (a
 * reminder, payments that came late), and that job scans every
 * organization — see `runsOverdueInThePast`.
 */
const FAKTURLY_DEMO_ORGANIZATION: DemoOrganization = {
  // Same details the PDFs showed when they came from env.COMPANY_*, so the
  // demo looks unchanged.
  details: {
    name: FAKTURLY_DEMO,
    orgNumber: DEMO_ORG_NUMBER.fakturlyDemo,
    vatNumber: 'SE559123456101',
    address: 'Sveavägen 1, 111 57 Stockholm',
    email: 'faktura@fakturly.se'
  },
  bankgiro: '123-4567',
  admin: DEMO_ACCOUNTS.admin,
  clients: [
    NORDSTROM,
    { name: 'Café Linnéa', email: 'linnea@cafe-linnea.example.se', phone: '031-98 76 54', address: 'Linnégatan 22, 413 04 Göteborg' },
    { name: 'Advokatbyrån Ek & Partner', email: 'ekonomi@ekpartner.example.se', phone: '08-555 010 20', address: 'Birger Jarlsgatan 6, 114 34 Stockholm' },
    { name: 'Solkraft Installationer AB', email: 'faktura@solkraft.example.se', phone: '040-12 34 56', address: 'Solgatan 3, 211 22 Malmö' },
    { name: 'Lund Design Studio', email: 'hej@lunddesign.example.se', phone: '046-22 33 44', address: 'Stora Gråbrödersgatan 9, 222 22 Lund' }
  ],
  scenarios: [
    // ── Eight months of history, oldest first ───────────────────
    { client: 2, daysAgo: 235, items: [{ description: 'Juridisk rådgivning, avtal', quantity: 6, unitPriceOre: kr(2_400), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 18 } },
    { client: 0, daysAgo: 228, items: [{ description: 'Projektledning, etapp 1', quantity: 40, unitPriceOre: kr(950), vatRate: VatRate.STANDARD }, { description: 'Resekostnader', quantity: 1, unitPriceOre: kr(3_200), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 29 } },
    { client: 1, daysAgo: 210, items: [{ description: 'Catering personalfest', quantity: 45, unitPriceOre: kr(285), vatRate: VatRate.REDUCED_12 }], outcome: { kind: 'paid', daysAfterIssue: 12 } },
    { client: 3, daysAgo: 198, items: [{ description: 'Systemdesign solcellsanläggning', quantity: 1, unitPriceOre: kr(28_500), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 41 } },
    { client: 4, daysAgo: 184, items: [{ description: 'Grafisk profil', quantity: 1, unitPriceOre: kr(42_000), vatRate: VatRate.STANDARD }, { description: 'Tryckt broschyr', quantity: 500, unitPriceOre: kr(18), vatRate: VatRate.REDUCED_6 }], outcome: { kind: 'paid', daysAfterIssue: 25 } },
    { client: 0, daysAgo: 170, items: [{ description: 'Projektledning, etapp 2', quantity: 52, unitPriceOre: kr(950), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 33 } },
    { client: 2, daysAgo: 155, items: [{ description: 'Bolagsrättslig utredning', quantity: 14, unitPriceOre: kr(2_400), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 22 } },
    { client: 1, daysAgo: 140, items: [{ description: 'Konferenslunch', quantity: 30, unitPriceOre: kr(195), vatRate: VatRate.REDUCED_12 }, { description: 'Lokalhyra', quantity: 1, unitPriceOre: kr(4_500), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 9 } },
    { client: 3, daysAgo: 126, items: [{ description: 'Installation, 24 paneler', quantity: 24, unitPriceOre: kr(3_100), vatRate: VatRate.STANDARD }, { description: 'Växelriktare', quantity: 2, unitPriceOre: kr(14_900), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 58 } },
    { client: 4, daysAgo: 112, items: [{ description: 'Webbdesign, landningssida', quantity: 1, unitPriceOre: kr(31_000), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 27 } },
    { client: 0, daysAgo: 98, items: [{ description: 'Projektledning, etapp 3', quantity: 48, unitPriceOre: kr(950), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 30 } },
    { client: 2, daysAgo: 84, items: [{ description: 'Tvistelösning, förberedelse', quantity: 9, unitPriceOre: kr(2_600), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 45 } },
    { client: 1, daysAgo: 70, items: [{ description: 'Frukostleverans, kvartal', quantity: 60, unitPriceOre: kr(89), vatRate: VatRate.REDUCED_12 }], outcome: { kind: 'paid', daysAfterIssue: 14 } },
    { client: 2, daysAgo: 64, items: [{ description: 'Rådgivning, felaktigt antal timmar', quantity: 22, unitPriceOre: kr(2_600), vatRate: VatRate.STANDARD }], outcome: { kind: 'credited', daysAfterIssue: 4 } },
    // ── Recent: the interesting ones ────────────────────────────
    { client: 3, daysAgo: 71, items: [{ description: 'Serviceavtal, år 1', quantity: 1, unitPriceOre: kr(12_000), vatRate: VatRate.STANDARD }], outcome: { kind: 'reminded', daysAfterIssue: 45 } }, // 41 days overdue, reminded
    { client: 4, daysAgo: 55, items: [{ description: 'Illustrationer, 12 st', quantity: 12, unitPriceOre: kr(1_800), vatRate: VatRate.STANDARD }], outcome: { kind: 'unpaid' } },  // 25 days overdue
    { client: 0, daysAgo: 42, items: [{ description: 'Projektledning, etapp 4', quantity: 36, unitPriceOre: kr(950), vatRate: VatRate.STANDARD }, { description: 'Utbildning arbetsmiljö', quantity: 1, unitPriceOre: kr(8_000), vatRate: VatRate.ZERO }], outcome: { kind: 'unpaid' } }, // 12 days overdue
    { client: 2, daysAgo: 20, items: [{ description: 'Löpande rådgivning', quantity: 4, unitPriceOre: kr(2_600), vatRate: VatRate.STANDARD }], outcome: { kind: 'unpaid' } },       // due in 10 days
    { client: 1, daysAgo: 8, items: [{ description: 'Catering styrelsemöte', quantity: 12, unitPriceOre: kr(240), vatRate: VatRate.REDUCED_12 }], outcome: { kind: 'unpaid' } },
    { client: 0, daysAgo: 3, items: [{ description: 'Slutbesiktning', quantity: 1, unitPriceOre: kr(15_000), vatRate: VatRate.STANDARD }], outcome: { kind: 'unpaid' } },
    { client: 4, daysAgo: 1, items: [{ description: 'Sociala medier, september', quantity: 1, unitPriceOre: kr(9_500), vatRate: VatRate.STANDARD }], outcome: { kind: 'draft' } }
  ]
}

/**
 * The second company: a smaller, shorter story, seeded after the first.
 * Its own number series (2026-0001 again: one series per organization,
 * ADR 56), and Nordström Bygg AB as a customer here too — one login, a
 * customer record with each seller.
 *
 * No back-dated overdue: nothing here pays late or is reminded, because
 * that would run the overdue job on a past date, and the job scans every
 * organization — the first company's unpaid invoices would gain interest
 * dated by THIS company's story. An invoice here may still be overdue
 * today: the one final run, as of now, finds it.
 */
const BERGSTROM_ORGANIZATION: DemoOrganization = {
  details: {
    name: BERGSTROM,
    orgNumber: DEMO_ORG_NUMBER.bergstrom,
    vatNumber: 'SE559214806701',
    address: 'Kungsgatan 44, 411 19 Göteborg',
    email: 'ekonomi@bergstromkonsult.example.se'
  },
  bankgiro: '765-4321',
  admin: DEMO_ACCOUNTS.otherAdmin,
  clients: [
    NORDSTROM,
    { name: 'Skogsglänta Förskola', email: 'ekonomi@skogsglanta.example.se', phone: '031-77 88 99', address: 'Glöntevägen 5, 436 39 Askim' },
    { name: 'Ternstedt Fastigheter AB', email: 'faktura@ternstedt.example.se', phone: '031-10 20 30', address: 'Södra Hamngatan 11, 411 14 Göteborg' }
  ],
  scenarios: [
    { client: 2, daysAgo: 150, items: [{ description: 'Strategiworkshop, ledningsgrupp', quantity: 2, unitPriceOre: kr(14_500), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 21 } },
    { client: 0, daysAgo: 118, items: [{ description: 'Processkartläggning, inköp', quantity: 18, unitPriceOre: kr(1_250), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 26 } },
    { client: 1, daysAgo: 96, items: [{ description: 'Verksamhetsplan, rådgivning', quantity: 6, unitPriceOre: kr(1_150), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 28 } },
    { client: 2, daysAgo: 74, items: [{ description: 'Hyresgästenkät, analys', quantity: 1, unitPriceOre: kr(22_000), vatRate: VatRate.STANDARD }], outcome: { kind: 'credited', daysAfterIssue: 3 } },
    { client: 2, daysAgo: 70, items: [{ description: 'Hyresgästenkät, analys (rättad)', quantity: 1, unitPriceOre: kr(19_500), vatRate: VatRate.STANDARD }], outcome: { kind: 'paid', daysAfterIssue: 24 } },
    { client: 0, daysAgo: 48, items: [{ description: 'Processkartläggning, uppföljning', quantity: 10, unitPriceOre: kr(1_250), vatRate: VatRate.STANDARD }], outcome: { kind: 'unpaid' } }, // 18 days overdue today
    { client: 1, daysAgo: 15, items: [{ description: 'Coachning, förskolechef', quantity: 4, unitPriceOre: kr(1_150), vatRate: VatRate.STANDARD }], outcome: { kind: 'unpaid' } },
    { client: 0, daysAgo: 6, items: [{ description: 'Workshop, säkerhetskultur på byggarbetsplatsen', quantity: 1, unitPriceOre: kr(16_000), vatRate: VatRate.STANDARD }, { description: 'Material och dokumentation', quantity: 1, unitPriceOre: kr(2_400), vatRate: VatRate.STANDARD }], outcome: { kind: 'unpaid' } },
    { client: 2, daysAgo: 2, items: [{ description: 'Förstudie, energieffektivisering', quantity: 1, unitPriceOre: kr(35_000), vatRate: VatRate.STANDARD }], outcome: { kind: 'draft' } }
  ]
}

/** In seeding order. Only the first may run the overdue job in the past. */
const DEMO_ORGANIZATIONS: readonly DemoOrganization[] = [FAKTURLY_DEMO_ORGANIZATION, BERGSTROM_ORGANIZATION]

/**
 * Would this scenario run the nightly overdue job on a date in the past?
 * A reminder runs it on the reminder's day (interest first, as the real
 * timeline would have it); a late payment on the payment's day.
 */
function runsOverdueInThePast(scenario: Scenario): boolean {
  if (scenario.outcome.kind === 'reminded') return true
  if (scenario.outcome.kind === 'paid') return scenario.outcome.daysAfterIssue > (scenario.termsDays ?? 30)
  return false
}

/**
 * The plan is checked before anything is deleted, so a story that breaks
 * the rule fails at once instead of leaving an empty demo at 03:00.
 */
function assertStoryFits(): void {
  for (const demo of DEMO_ORGANIZATIONS.slice(1)) {
    if (demo.scenarios.some(runsOverdueInThePast)) {
      throw new Error(
        `Demo: ${demo.details.name} runs the overdue job in the past. Only the first organization may: ` +
          'the job scans every organization, so it would back-date interest on the others.'
      )
    }
  }
}

// ─────────────────────────────────────────────────────────────
// The script
// ─────────────────────────────────────────────────────────────

type Counts = { paid: number; overdue: number; drafts: number; credited: number; reminded: number }

export type DemoOrganizationSummary = Counts & {
  name: string
  /** Customer records: one per customer this company invoices. */
  clients: number
  /** Documents in this company's number series, credit notes included. */
  invoices: number
}

export type DemoSummary = Counts & {
  organizations: number
  /** Logins: each company's admin, and each customer login ONCE — a
   *  customer of both companies has one login and two customer records. */
  users: number
  /** Customer records, every company's. */
  clients: number
  /** Documents in every series, credit notes included. */
  invoices: number
  byOrganization: DemoOrganizationSummary[]
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Wipes the database and rebuilds the demo dataset.
 *
 * `now` is a parameter for the same reason it is in the overdue job: a seed
 * whose output depends on a hidden clock cannot be tested, and "what does the
 * dashboard look like on the 1st of a month" is a question worth answering.
 *
 * `allowUnknownOrganizations` lets the wipe delete organizations the demo
 * did not seed — outside production only (guard.ts); the tests use it on a
 * database other test files share. Without it, the wipe refuses them.
 */
export async function resetDemoData(
  now: Date = new Date(),
  options: { allowUnknownOrganizations?: boolean } = {}
): Promise<DemoSummary> {
  if (isProduction && !env.DEMO_MODE) {
    throw new Error(
      'Refusing to wipe a production database. Set DEMO_MODE=true if this really is the demo.'
    )
  }
  assertStoryFits()

  const mayWipeUnknown = mayWipeUnknownOrganizations({
    production: isProduction,
    allowUnknownOrganizations: options.allowUnknownOrganizations,
    envFlag: env.ALLOW_WIPE_UNKNOWN_ORGS
  })
  await wipeEverything({ refuseUnknownOrganizations: !mayWipeUnknown })

  const seeded: SeededOrganization[] = []
  for (const demo of DEMO_ORGANIZATIONS) {
    seeded.push(await seedOrganization(demo, now))
  }

  // The nightly job, ONCE, as of today, for every organization: everything
  // still unpaid and past due becomes OVERDUE with interest calculated to
  // the day — and its ledger rows are dated today, which is when the job
  // accrued them. Once, after every company exists, because the job is
  // cross-tenant: run per company, the first run would already have done
  // the second company's work.
  await runOverdueCheck(now)

  // Audit rows were written by the services with today's timestamp. Left as
  // they are: the audit log records when the seed ran, which is the truth.

  // Overdue is counted from the rows, after the run: an invoice the story
  // already made overdue in the past (the reminded one) is not "newly"
  // overdue today, and counting the run's newcomers missed it.
  const byOrganization: DemoOrganizationSummary[] = []
  for (const { summary, organizationId } of seeded) {
    byOrganization.push({ ...summary, overdue: await prisma.invoice.count({ where: { organizationId, status: 'OVERDUE' } }) })
  }
  const total = (key: keyof Counts | 'clients' | 'invoices') =>
    byOrganization.reduce((sum, organization) => sum + organization[key], 0)
  const customerLogins = new Set(DEMO_ORGANIZATIONS.flatMap((demo) => demo.clients.map((client) => client.email)))

  return {
    organizations: DEMO_ORGANIZATIONS.length,
    users: DEMO_ORGANIZATIONS.length + customerLogins.size,
    clients: total('clients'),
    invoices: total('invoices'),
    paid: total('paid'),
    overdue: total('overdue'),
    drafts: total('drafts'),
    credited: total('credited'),
    reminded: total('reminded'),
    byOrganization
  }
}

type SeededOrganization = {
  organizationId: string
  /** Without `overdue`, which only the final run decides. */
  summary: Omit<DemoOrganizationSummary, 'overdue'>
}

/** One company: itself, its admin, its customers, its story. */
async function seedOrganization(demo: DemoOrganization, now: Date): Promise<SeededOrganization> {
  // ── The organization, before anyone who belongs to it ────────
  // Through the real validator and service, like everything else here —
  // all but the deliberately unpayable bankgiro.
  const organization = await organizationService.createOrganization({
    ...createOrganizationSchema.parse(demo.details),
    bankgiro: demo.bankgiro
  })

  // ── People ───────────────────────────────────────────────────
  const admin = await prisma.user.create({
    data: {
      email: demo.admin.email,
      password: await hashPassword(demo.admin.password),
      role: 'ADMIN',
      organizationId: organization.id,
      passwordSetAt: now
    },
    select: { id: true }
  })

  // The admin as services see them — every invoice below is written within
  // this organization, exactly as when a real admin clicks the buttons.
  const actor = { userId: admin.id, organizationId: organization.id }

  const clientIds: string[] = []
  for (const client of demo.clients) {
    // A customer already provisioned by the first company keeps its login;
    // this company gets a customer record of its own (ADR 56).
    const created = await clientRepository.provisionClient(organization.id, {
      email: client.email,
      passwordHash: await hashPassword(client.password ?? generateTemporaryPassword()),
      name: client.name,
      phone: client.phone,
      address: client.address
    })
    // The showcase customer has a known password, published on the landing
    // page: an activated login. The scenery customers keep a random one
    // nobody knows — pending, exactly like a real unanswered invite.
    if (client.password) {
      await prisma.user.update({ where: { id: created.userId }, data: { passwordSetAt: now } })
      // …and has signed in, so each company's clients page shows the
      // invite accepted (the marker is per customer record).
      await clientRepository.markSignedIn(created.userId, now)
    }
    clientIds.push(created.clientId)
  }

  // ── Invoices, in the order they happened ─────────────────────
  const counts = { paid: 0, drafts: 0, credited: 0, reminded: 0 }

  // Oldest first, so invoice numbers increase with the dates. The series
  // would be legal either way, but a dashboard where 2026-0003 predates
  // 2026-0001 raises a question nobody should have to answer.
  const ordered = [...demo.scenarios].sort((a, b) => b.daysAgo - a.daysAgo)

  for (const scenario of ordered) {
    const issuedAt = new Date(now.getTime() - scenario.daysAgo * DAY_MS)
    const dueAt = new Date(issuedAt.getTime() + (scenario.termsDays ?? 30) * DAY_MS)
    const clientId = clientIds[scenario.client]
    if (!clientId) throw new Error(`Scenario references unknown client ${scenario.client}`)

    // The real service: totals, VAT, numbering, audit row.
    const invoice = await invoiceService.createInvoice(
      { clientId, dueDate: dueAt, items: scenario.items },
      actor
    )

    // Still a draft, so its dates are the admin's to set — exactly what an
    // edit of a draft does. (Not a ledger row: nothing is issued yet.)
    await prisma.invoice.update({
      where: { id: invoice.id },
      data: { issueDate: issuedAt, createdAt: issuedAt }
    })

    if (scenario.outcome.kind === 'draft') {
      counts.drafts += 1
      continue
    }

    // The real send, on its day: DRAFT -> SENT, and the ledger row dated
    // when it happened.
    await invoiceService.sendInvoice(invoice.id, actor, {}, issuedAt)

    if (scenario.outcome.kind === 'credited') {
      const creditedAt = new Date(issuedAt.getTime() + scenario.outcome.daysAfterIssue * DAY_MS)
      // Dated in the past by the service itself, so the archived document
      // shows the same date as the row (it is stored at issue, and never
      // re-rendered afterwards) and the ledger rows carry it too.
      await invoiceService.issueCreditNote(invoice.id, actor, {}, creditedAt)
      counts.credited += 1
      continue
    }

    if (scenario.outcome.kind === 'reminded') {
      const remindedAt = new Date(issuedAt.getTime() + scenario.outcome.daysAfterIssue * DAY_MS)
      // Interest first, as the real timeline would have it, then the fee —
      // both dated the reminder's day.
      await runOverdueCheck(remindedAt)
      const charged = await invoiceRepository.chargeReminderFee(
        organization.id,
        invoice.id,
        REMINDER_FEE_ORE,
        remindedAt
      )
      if (!charged) throw new Error(`Demo: could not charge reminder fee on ${invoice.invoiceNumber}`)
      await prisma.emailLog.create({
        data: { invoiceId: invoice.id, recipient: demo.clients[scenario.client]!.email, type: 'REMINDER', providerMessageId: 'demo', sentAt: remindedAt }
      })
      counts.reminded += 1
      continue
    }

    if (scenario.outcome.kind === 'paid') {
      const paidAt = new Date(issuedAt.getTime() + scenario.outcome.daysAfterIssue * DAY_MS)

      // Paid after the due date? Then interest had accrued by the time the
      // money arrived. Running the real overdue job as of that day produces
      // exactly the rows the scheduler would have written, dated that day.
      if (paidAt > dueAt) {
        await runOverdueCheck(paidAt)
      }

      const current = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
      const paid = await invoiceRepository.markPaid(
        organization.id,
        invoice.id,
        {
          stripePaymentId: `pi_demo_${demo.details.orgNumber.replace('-', '')}_${invoice.invoiceNumber.replace('-', '')}`,
          amountOre: current.grossTotalOre + current.lateFeeOre
        },
        paidAt
      )
      if (!paid) throw new Error(`Demo: could not mark ${invoice.invoiceNumber} paid`)
      counts.paid += 1
    }
  }

  return {
    organizationId: organization.id,
    summary: {
      name: demo.details.name,
      clients: demo.clients.length,
      invoices: demo.scenarios.length + counts.credited, // each credit note is a document too
      ...counts
    }
  }
}

/**
 * Deletes every row in every table, in foreign-key order.
 *
 * With `refuseUnknownOrganizations` (the default; always, in production),
 * it first makes sure every organization is one the demo seeds, and deletes
 * nothing if not. The check runs in the wipe's own transaction, with
 * "Organization" locked against inserts, so a company created by
 * `org:create` a moment earlier cannot slip in between the check and the
 * delete. It refuses with a count, never the numbers: an
 * organisationsnummer can be a person's.
 *
 * The lock has a price, accepted (ADR 56, round 10): a request that already
 * holds a row lock the wipe needs, and then waits for "Organization", is a
 * deadlock. PostgreSQL ends one of the two with an error — loud, and the
 * reset runs again the next night.
 *
 * Also clears the Redis keys that hold login state — rate-limit counters,
 * failed-attempt counts, revoked tokens — so a demo account that a visitor
 * locked out yesterday works again this morning. BullMQ's own keys are NOT
 * touched: the queue that is running this very job lives there.
 */
async function wipeEverything({ refuseUnknownOrganizations }: { refuseUnknownOrganizations: boolean }): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      if (refuseUnknownOrganizations) {
        // EXCLUSIVE: reads go on, inserts (and the key locks a new user or
        // invoice takes on its organization) wait until this commits.
        await tx.$executeRaw`LOCK TABLE "Organization" IN EXCLUSIVE MODE`
        const unknown = await tx.organization.count({ where: { orgNumber: { notIn: [...DEMO_ORG_NUMBERS] } } })
        if (unknown > 0) {
          throw new Error(
            `Refusing to wipe: ${unknown} organization(s) exist that the demo did not seed. ` +
              'A real tenant must never live on a DEMO_MODE deployment (ADR 56).' +
              (isProduction ? '' : ' On a development database of test companies, ALLOW_WIPE_UNKNOWN_ORGS=1 wipes them anyway.')
          )
        }
      }

      // First: an archived document points at its invoice, and the foreign
      // key refuses to drop an invoice that still has one. The ONLY delete of
      // IssuedDocument in src/ — the demo's whole database goes every night;
      // a test keeps every other path from ever removing an archived document,
      // and the database refuses a delete unless the transaction declares a
      // wipe, as this line does (set_config(…, true) = SET LOCAL: it ends
      // with this transaction). The same flag lets the lines of issued
      // invoices go (invoice_item_frozen).
      await tx.$executeRaw`SELECT set_config('fakturly.archive_wipe', 'on', true)`
      await tx.issuedDocument.deleteMany()
      await tx.transaction.deleteMany()
      await tx.invoiceItem.deleteMany()
      await tx.emailLog.deleteMany()
      await tx.invoice.deleteMany()
      await tx.processedWebhookEvent.deleteMany()
      await tx.passwordToken.deleteMany()
      await tx.refreshToken.deleteMany()
      await tx.auditLog.deleteMany()
      await tx.client.deleteMany()
      await tx.user.deleteMany()
      await tx.invoiceNumberSeries.deleteMany()
      // Last: every table above points at an organization, and the foreign
      // keys refuse to drop one that anything still references.
      await tx.organization.deleteMany()
    },
    // An interactive transaction gives up after 5 s by default; a wipe over
    // a remote database (Supabase) is a dozen round trips.
    { timeout: 60_000 }
  )

  for (const pattern of ['fakturly:rl:*', 'fakturly:login:fail:*', 'fakturly:denylist:*']) {
    const keys = await redis.keys(pattern)
    if (keys.length > 0) await redis.del(...keys)
  }
}
