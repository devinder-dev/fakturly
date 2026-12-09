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
import type { OrganizationRecord } from '../repositories/organization.repository.ts'
import type { CreateOrganizationInput, UpdateOrganizationInput } from '../validators/organization.validator.ts'
import { vatNumberMatches } from '../validators/organization.validator.ts'
import type { Actor } from '../types/auth.ts'
import type { RequestContext } from './auth.service.ts'
import { record, AuditAction, AuditResource } from './audit.service.ts'
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.ts'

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

  const updated = await organizationRepository.updateOrganization(actor.organizationId, input)

  // Separate from the update, like every audit write: a failed audit must
  // not undo a change the admin was told succeeded.
  await record({
    action: AuditAction.ORGANIZATION_UPDATED,
    resource: AuditResource.ORGANIZATION,
    userId: actor.userId,
    organizationId: actor.organizationId,
    resourceId: actor.organizationId,
    ipAddress: context.ip,
    userAgent: context.userAgent
  })

  return updated
}
