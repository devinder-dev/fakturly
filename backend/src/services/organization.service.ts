// organization.service.ts — creating tenants, and an admin's own company
// details.
//
// There is no HTTP route that creates an organization. A new tenant is an
// operator decision (a contract, a customer of Fakturly itself), so it comes
// from `bun run org:create` on the server — the same reasoning that keeps
// the first ADMIN out of reach of HTTP (prisma/seed.ts). Admins will edit
// their OWN organization's details later; they never create or pick one.

import { Prisma } from '../generated/prisma/client.ts'
import * as organizationRepository from '../repositories/organization.repository.ts'
import * as userRepository from '../repositories/user.repository.ts'
import { sendChangeNoticeToAdmin, sendChangeNoticeToPreviousAddress } from './email.service.ts'
import { spendChangeNotice } from './sendLimits.service.ts'
import { captureException } from '../lib/sentry.ts'
import { env } from '../lib/env.ts'
import type { OrganizationRecord } from '../repositories/organization.repository.ts'
import type { CreateOrganizationInput, UpdateOrganizationInput } from '../validators/organization.validator.ts'
import { vatNumberMatches, organizationNameSchema } from '../validators/organization.validator.ts'
import type { Actor } from '../types/auth.ts'
import type { RequestContext } from './auth.service.ts'
import { record, AuditAction, AuditResource } from './audit.service.ts'
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.ts'

/**
 * Creates an organization from already-validated input.
 *
 * The unique index on orgNumber is the real duplicate check. A lookup first
 * ("does it exist? no? insert") would race: two runs at once both find
 * nothing and both insert. Catching P2002 cannot race.
 */
export async function createOrganization(
  input: CreateOrganizationInput
): Promise<OrganizationRecord> {
  let organization: OrganizationRecord
  try {
    organization = await organizationRepository.createOrganization(input)
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      // Specific on purpose, unlike the API's deliberately vague 409: only an
      // operator can reach this. It still does not echo the number back —
      // for an enskild firma the organisationsnummer IS the owner's
      // personnummer, i.e. personal data, so it stays out of messages and logs.
      throw new ConflictError('Det finns redan en organisation med det organisationsnumret')
    }
    throw error
  }

  // userId null: no person in the system did this. The row still says what
  // was created and when, which is what a later "where did this tenant come
  // from?" needs.
  await record({
    action: AuditAction.ORGANIZATION_CREATED,
    resource: AuditResource.ORGANIZATION,
    userId: null,
    organizationId: organization.id,
    resourceId: organization.id
  })

  return organization
}

// ─────────────────────────────────────────────────────────────
// The admin's own organization
// ─────────────────────────────────────────────────────────────
//
// No id anywhere: the organization is the one in the caller's token. A route
// without an id cannot be pointed at someone else's company (no IDOR to get
// wrong), and toActor() has already refused a customer, whose token carries
// no organization at all.

export async function getOwnOrganization(actor: Actor): Promise<OrganizationRecord> {
  const organization = await organizationRepository.findOrganizationById(actor.organizationId)
  if (!organization) throw new NotFoundError('Organisationen')
  return organization
}

/**
 * Edits the caller's own company details.
 *
 * Reaches drafts and invoices issued from now on. An issued invoice keeps
 * the seller frozen on it when it was issued — the PDF of last month's
 * invoice still shows last month's name and address, as the law requires.
 */
export async function updateOwnOrganization(
  input: UpdateOrganizationInput,
  actor: Actor,
  context: RequestContext = {}
): Promise<OrganizationRecord> {
  // The public demo's company is shared by every visitor, and its PDFs are
  // downloaded by strangers: one visitor's real bankgiro on them would take
  // the next visitor's money (round 7). The settings page shows it read-only.
  if (env.DEMO_MODE) {
    throw new ForbiddenError('Företagsuppgifterna kan inte ändras i demon')
  }

  const current = await getOwnOrganization(actor)

  // Checked against the STORED organisationsnummer, which this request
  // cannot change. Read-then-write is safe here for that reason: the number
  // compared against is immutable.
  if (typeof input.vatNumber === 'string' && !vatNumberMatches(input.vatNumber, current.orgNumber)) {
    throw new ValidationError('Momsregistreringsnumret matchar inte organisationsnumret', [
      // The same detail shape a Zod failure gets (plugins/errorHandler.ts),
      // so the form shows it under the field like any other.
      { field: 'vatNumber', message: 'Momsregistreringsnumret matchar inte organisationsnumret' }
    ])
  }

  // "before" is read under the update's own row lock, so it is exactly what
  // this change replaced — even with another PATCH a moment earlier.
  const { before, after } = await organizationRepository.updateOrganization(actor.organizationId, input)
  const changes = changedFields(before, after)

  // Separate from the update, like every audit write: a failed audit must
  // not undo a change the admin was told succeeded. WITH what changed: a
  // bankgiro switched to someone else's account and back again would
  // otherwise leave two identical "something changed" rows (audit M1).
  await record({
    action: AuditAction.ORGANIZATION_UPDATED,
    resource: AuditResource.ORGANIZATION,
    userId: actor.userId,
    organizationId: actor.organizationId,
    resourceId: actor.organizationId,
    ipAddress: context.ip,
    userAgent: context.userAgent,
    details: detailsOf(changes)
  })

  await noticeOfChange(before, after, changes)
  return after
}

/**
 * Renames an organization — the operator's command (`bun run org:rename`),
 * never an admin's (owner's decision, round 7: see updateOrganizationSchema).
 *
 * Found by organisationsnummer, the identity the operator knows the company
 * by. The name passes the same rule as at creation. Audited under the
 * organization with no acting user, from → to, so its admins see in their
 * own audit view that and when Fakturly renamed them. Issued invoices keep
 * the name they were issued with, as for any other change.
 */
export async function renameOrganization(orgNumber: string, name: string): Promise<OrganizationRecord> {
  // A lookup key here, not a new value: only the spelling is normalised.
  // An unknown or malformed number is simply not found.
  const digits = orgNumber.replace(/[\s-]/g, '')
  const newName = organizationNameSchema.parse(name)

  const organization = /^\d{10}$/.test(digits)
    ? await organizationRepository.findOrganizationByOrgNumber(`${digits.slice(0, 6)}-${digits.slice(6)}`)
    : null
  if (!organization) throw new NotFoundError('Organisationen')

  const { before, after } = await organizationRepository.updateOrganization(organization.id, { name: newName })
  if (before.name === after.name) return after

  await record({
    action: AuditAction.ORGANIZATION_CHANGED,
    resource: AuditResource.ORGANIZATION,
    userId: null,
    organizationId: after.id,
    resourceId: after.id,
    details: { by: 'operator', changed: { name: { from: before.name, to: after.name } } }
  })
  return after
}

/** The editable fields, with the label a notice shows for each. */
const EDITABLE: Array<{ field: keyof organizationRepository.UpdateOrganizationData; label: string }> = [
  { field: 'address', label: 'Adress' },
  { field: 'email', label: 'E-post' },
  { field: 'vatNumber', label: 'Momsreg.nr' },
  { field: 'bankgiro', label: 'Bankgiro' },
  { field: 'fSkatt', label: 'F-skatt' },
  { field: 'paymentTermsDays', label: 'Betalningsvillkor (dagar)' }
]

type Change = { field: string; label: string; from: string | number | boolean | null; to: string | number | boolean | null }

/** What actually differs — a PATCH that resends today's value changes nothing. */
function changedFields(before: OrganizationRecord, after: OrganizationRecord): Change[] {
  return EDITABLE.filter(({ field }) => before[field] !== after[field]).map(({ field, label }) => ({
    field,
    label,
    from: before[field],
    to: after[field]
  }))
}

const detailsOf = (changes: Change[]) => ({
  changed: Object.fromEntries(changes.map((c) => [c.field, { from: c.from, to: c.to }]))
})

/**
 * The fields where a silent change is how money or mail gets redirected:
 * where customers pay, and where their replies go. (The name is
 * operator-only now, so no PATCH can change it.)
 */
const NOTIFY_ON = new Set(['email', 'bankgiro'])

/**
 * Tells the people who did NOT make the change (audit M1).
 *
 * Every admin gets the change in full, from → to: they belong to the
 * company, and the values are its own. The PREVIOUS company address gets
 * only what Fakturly itself vouches for — the organisationsnummer, WHICH
 * fields changed, and what to do — and no text any admin typed (round 7):
 * that address was itself chosen by an admin, maybe to be a stranger's,
 * and a notice carrying the admin's words would be a way to mail a
 * stranger anything, from our domain.
 *
 * At most CHANGE_NOTICES_PER_DAY per organization. Beyond it the change
 * stands and is audited; only the notice is skipped, loudly.
 *
 * Never throws: the change is committed and the admin will be told it
 * succeeded. A mail or Redis failure here is logged and sent to Sentry —
 * it must not turn a saved change into a 500 the admin would retry.
 */
async function noticeOfChange(
  before: OrganizationRecord,
  after: OrganizationRecord,
  changes: Change[]
): Promise<void> {
  if (!changes.some((change) => NOTIFY_ON.has(change.field))) return

  const changedAt = new Date()
  // Never throws: the change is saved, audited and answered 200 whatever
  // happens to the emails. Each half fails on its own, so a Redis or mail
  // error in one cannot silence the other.
  const failed = (step: string) => (error: unknown) => {
    console.error(`[organization] ${step} failed after the change was saved`, {
      organizationId: after.id,
      error: error instanceof Error ? error.message : String(error)
    })
    captureException(error, { organizationId: after.id })
  }

  // 1. The admins, always, with every value from → to. Their accounts are
  //    made by the operator, so this mails no one a seller picked — and no
  //    budget may silence it: the sixth bankgiro change of the day is the
  //    one that most needs telling (round-7 security audit, L2).
  let admins: Awaited<ReturnType<typeof userRepository.findAdminsOfOrganization>>
  try {
    admins = await userRepository.findAdminsOfOrganization(after.id)
  } catch (error) {
    failed('reading the admins for the change notice')(error)
    return // without the admin list, the previous address may be an admin's
  }
  // Every admin address is known BEFORE any send, so a failed send to an
  // admin still counts as "an admin was told" below — that address must
  // never get the stranger's version instead.
  const adminAddresses = new Set(admins.map((admin) => admin.email.toLowerCase()))
  const changeLines = changes.map((change) => ({
    label: change.label,
    from: change.from === null ? '(inget)' : String(change.from),
    to: change.to === null ? '(inget)' : String(change.to)
  }))
  // One try per admin (round 8): a mail error for the first admin must not
  // leave the second, or the previous address, untold.
  for (const admin of admins) {
    try {
      await sendChangeNoticeToAdmin({
        to: admin.email,
        organizationName: after.name,
        orgNumber: after.orgNumber,
        changes: changeLines,
        changedAt,
        userId: admin.id
      })
    } catch (error) {
      failed('change notice to an admin')(error)
    }
  }

  // 2. The previous company address — chosen by an admin earlier, so
  //    possibly a stranger: no typed text, and at most a few a day.
  if (adminAddresses.has(before.email.toLowerCase())) return // told above
  try {
    if (!(await spendChangeNotice(after.id))) {
      console.error('[organization] change notice budget spent for today — previous address not notified', {
        organizationId: after.id,
        fields: changes.map((change) => change.field)
      })
      captureException(new Error('Change notice budget spent; previous address not notified'), {
        organizationId: after.id
      })
      return
    }
    await sendChangeNoticeToPreviousAddress({
      to: before.email,
      orgNumber: after.orgNumber,
      fields: changes.map((change) => change.label),
      changedAt
    })
  } catch (error) {
    failed('change notice to the previous address')(error)
  }
}
