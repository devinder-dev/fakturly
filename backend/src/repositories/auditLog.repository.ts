// auditLog.repository.ts — the audit log. Inserts and reads; never anything else.
//
// There is no update and no delete in this file, and there never will be.
// An audit log that can be edited is not evidence. Swedish bookkeeping law
// requires these records to be retained, and the whole value of the table is
// that a row, once written, is permanent.

import { prisma } from '../lib/prisma.ts'
import type { Prisma } from '../generated/prisma/client.ts'

export type AuditEntry = {
  /** Null when the acting user is unknown — e.g. a login for an email that does not exist. */
  userId?: string | null | undefined
  /** The organization the event belongs to; null for one that belongs to none. */
  organizationId?: string | null | undefined
  /** What was attempted, when no user matched. This is how credential stuffing becomes visible. */
  email?: string | null | undefined
  action: string
  resource: string
  resourceId?: string | null | undefined
  ipAddress?: string | null | undefined
  userAgent?: string | null | undefined
  /** What changed, where "something changed" is not evidence enough. */
  details?: Prisma.InputJsonObject | undefined
}

/**
 * Inserts one audit row.
 *
 * Note that this uses the global prisma client and NOT an interactive
 * transaction, and it deliberately accepts no transaction client as an
 * argument. That is a design decision, not an omission:
 *
 * If an audit write shared a transaction with the operation it records, a
 * rollback would erase the evidence that anything was attempted. For a failed
 * login that is exactly backwards — the rollback deletes precisely the record
 * you need. Keeping this outside means the log survives whatever happens to
 * the business operation.
 */
export async function createAuditEntry(entry: AuditEntry): Promise<void> {
  await prisma.auditLog.create({
    data: {
      userId: entry.userId ?? null,
      organizationId: entry.organizationId ?? null,
      email: entry.email ?? null,
      action: entry.action,
      resource: entry.resource,
      resourceId: entry.resourceId ?? null,
      ipAddress: entry.ipAddress ?? null,
      userAgent: entry.userAgent ?? null,
      ...(entry.details ? { details: entry.details } : {})
    }
  })
}

/**
 * Inserts the row unless one with the same action already exists for the
 * same record in the same organization. True when THIS call inserted it.
 *
 * For events that happen once per record and must be recorded exactly once
 * however many requests race to record them — the archive's witness, the
 * hash of a stored document (ADR 56, round 8).
 *
 * "Look, and insert if absent" is two statements; two callers can both
 * look, both find nothing, and both insert. A transaction-scoped advisory
 * lock on (action, record) makes the pair atomic: the second caller waits
 * for the first to commit, then finds its row. The lock is a number, not a
 * table row, and ends with the transaction — nothing else is blocked.
 *
 * Still its own transaction, never the caller's: the rule above holds.
 */
export async function createAuditEntryOnce(entry: AuditEntry & { resourceId: string }): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`audit-once:${entry.action}:${entry.resourceId}`}, 0))`
    const existing = await tx.auditLog.findFirst({
      where: { action: entry.action, resourceId: entry.resourceId, organizationId: entry.organizationId ?? null },
      select: { id: true }
    })
    if (existing) return false
    await tx.auditLog.create({
      data: {
        userId: entry.userId ?? null,
        organizationId: entry.organizationId ?? null,
        email: entry.email ?? null,
        action: entry.action,
        resource: entry.resource,
        resourceId: entry.resourceId,
        ipAddress: entry.ipAddress ?? null,
        userAgent: entry.userAgent ?? null,
        ...(entry.details ? { details: entry.details } : {})
      }
    })
    return true
  })
}

// ─────────────────────────────────────────────────────────────
// Reading
// ─────────────────────────────────────────────────────────────

/**
 * Whether an event has been recorded for a record in an organization.
 * Served by the (resourceId, action) index, so it is cheap enough to ask on
 * every download of an issued document.
 */
export async function auditEntryExists(
  organizationId: string | null,
  action: string,
  resourceId: string
): Promise<boolean> {
  const row = await prisma.auditLog.findFirst({
    where: { action, resourceId, organizationId },
    select: { id: true }
  })
  return row !== null
}

export type AuditLogRow = {
  id: string
  action: string
  resource: string
  resourceId: string | null
  /** The acting user's email, looked up now — the row stores only the id. */
  actorEmail: string | null
  /** The email that was attempted, for events with no user (failed logins). */
  email: string | null
  ipAddress: string | null
  userAgent: string | null
  createdAt: Date
}

export type AuditLogFilter = {
  limit: number
  offset: number
  action?: string | undefined
  resourceId?: string | undefined
  userId?: string | undefined
}

export type AuditLogPage = {
  entries: AuditLogRow[]
  total: number
}

/**
 * A page of ONE organization's log, newest first.
 *
 * The scope is `organizationId` and nothing else (ADR 56) — never "rows
 * whose user is one of this organization's staff". An invite is filed under
 * no organization (it concerns a login, which belongs to none) but carries
 * the inviting admin's userId. Selecting by staff would show that row for a
 * brand-new customer and not for someone else's existing one, and the
 * identical 201 of POST /clients would have been for nothing. The filters
 * below only narrow WITHIN the scope: another organization's userId or
 * resourceId matches nothing here, which says nothing about whether it exists.
 *
 * [organizationId, createdAt] is the index this reads by. resourceId is not
 * indexed — "everything that happened to this invoice" is a rare,
 * human-driven query, scanned within one organization's rows.
 */
export async function findAuditEntries(
  organizationId: string,
  filter: AuditLogFilter
): Promise<AuditLogPage> {
  const where = {
    organizationId,
    ...(filter.action ? { action: filter.action } : {}),
    ...(filter.resourceId ? { resourceId: filter.resourceId } : {}),
    ...(filter.userId ? { userId: filter.userId } : {})
  }

  const [rows, total] = await prisma.$transaction([
    prisma.auditLog.findMany({
      where,
      select: {
        id: true,
        action: true,
        resource: true,
        resourceId: true,
        email: true,
        ipAddress: true,
        userAgent: true,
        details: true,
        createdAt: true,
        user: { select: { email: true } }
      },
      orderBy: { createdAt: 'desc' },
      take: filter.limit,
      skip: filter.offset
    }),
    prisma.auditLog.count({ where })
  ])

  return {
    entries: rows.map((row) => ({
      id: row.id,
      action: row.action,
      resource: row.resource,
      resourceId: row.resourceId,
      actorEmail: row.user?.email ?? null,
      email: row.email,
      ipAddress: row.ipAddress,
      userAgent: row.userAgent,
      details: row.details,
      createdAt: row.createdAt
    })),
    total
  }
}
