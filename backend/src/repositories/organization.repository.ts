// organization.repository.ts — database queries for Organization. Nothing else.
//
// An organization is the tenant itself, so these functions do not take an
// organizationId "scope" the way client or invoice queries will: there is
// nothing above an organization to scope it by. That is also why they must
// never be reachable with an id from a request — an admin's own organization
// comes from their token, not from a URL.

import { prisma } from '../lib/prisma.ts'

/** Every column an organization has. Explicit, so a column added later is
 *  not returned anywhere until someone decides it should be. */
const organizationSelect = {
  id: true,
  name: true,
  orgNumber: true,
  vatNumber: true,
  address: true,
  email: true,
  bankgiro: true,
  fSkatt: true,
  paymentTermsDays: true,
  createdAt: true,
  updatedAt: true
} as const

export type OrganizationRecord = {
  id: string
  name: string
  orgNumber: string
  vatNumber: string | null
  address: string
  email: string
  bankgiro: string | null
  fSkatt: boolean
  paymentTermsDays: number
  createdAt: Date
  updatedAt: Date
}

export type CreateOrganizationData = {
  name: string
  orgNumber: string
  vatNumber?: string | undefined
  address: string
  email: string
  bankgiro?: string | undefined
  fSkatt: boolean
  paymentTermsDays: number
}

export async function createOrganization(
  data: CreateOrganizationData
): Promise<OrganizationRecord> {
  return prisma.organization.create({
    data: {
      name: data.name,
      orgNumber: data.orgNumber,
      vatNumber: data.vatNumber ?? null,
      address: data.address,
      email: data.email,
      bankgiro: data.bankgiro ?? null,
      fSkatt: data.fSkatt,
      paymentTermsDays: data.paymentTermsDays
    },
    select: organizationSelect
  })
}

/**
 * An organization by id — never one a request names. Callers pass either
 * the admin's organization from the verified token, or the organizationId
 * of a row already loaded through an ownership check (an invoice being
 * rendered or emailed, whose seller this is).
 */
export async function findOrganizationById(id: string): Promise<OrganizationRecord | null> {
  return prisma.organization.findUnique({ where: { id }, select: organizationSelect })
}

/**
 * Looks an organization up by its organisationsnummer.
 *
 * For operator tools (seeding the first admin), where a human knows the
 * company's number but not our internal id. The caller must pass the
 * normalised form — see orgNumberSchema.
 */
export async function findOrganizationByOrgNumber(
  orgNumber: string
): Promise<OrganizationRecord | null> {
  return prisma.organization.findUnique({ where: { orgNumber }, select: organizationSelect })
}

export type UpdateOrganizationData = {
  name?: string | undefined
  vatNumber?: string | null | undefined
  address?: string | undefined
  email?: string | undefined
  bankgiro?: string | null | undefined
  fSkatt?: boolean | undefined
  paymentTermsDays?: number | undefined
}

/**
 * Changes an organization's details, and returns them as they were just
 * before AND just after — the "from" and "to" of the audit row.
 *
 * The id comes from the caller's verified token (an admin) or from the
 * operator's command line (a rename), never from a request body. Field by
 * field, not `data: input`: the organisationsnummer is not in this type and
 * can never be written here, whatever a caller sends.
 *
 * The "before" is read under a row lock (SELECT … FOR UPDATE) in the same
 * transaction as the write. Read outside it, two PATCHes at once could both
 * read the same old bankgiro, and the second audit row would claim a change
 * "from" a value that had already been replaced — the log would hide the
 * first change. Locked, the second waits for the first to commit and reads
 * what the first wrote (round 7).
 */
export async function updateOrganization(
  id: string,
  data: UpdateOrganizationData
): Promise<{ before: OrganizationRecord; after: OrganizationRecord }> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE "id" = ${id} FOR UPDATE`
    const before = await tx.organization.findUniqueOrThrow({ where: { id }, select: organizationSelect })
    const after = await tx.organization.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.vatNumber !== undefined ? { vatNumber: data.vatNumber } : {}),
        ...(data.address !== undefined ? { address: data.address } : {}),
        ...(data.email !== undefined ? { email: data.email } : {}),
        ...(data.bankgiro !== undefined ? { bankgiro: data.bankgiro } : {}),
        ...(data.fSkatt !== undefined ? { fSkatt: data.fSkatt } : {}),
        ...(data.paymentTermsDays !== undefined ? { paymentTermsDays: data.paymentTermsDays } : {})
      },
      select: organizationSelect
    })
    return { before, after }
  })
}
