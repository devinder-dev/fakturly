// audit.service.ts — records security-relevant events.
//
// Two rules govern everything in this file:
//
//   1. The audit write NEVER shares a transaction with the operation it
//      records. A rollback must not erase the evidence.
//   2. A failed audit write NEVER fails the user's operation. If Postgres
//      hiccups while logging a successful login, the user still logs in.
//
// Rule 2 is a genuine trade-off and worth stating plainly. Some regulated
// systems do the opposite — if it cannot be logged, it must not happen. That
// is defensible for money movement. For authentication it would mean a
// logging glitch locks every customer out, which is a worse outcome than a
// gap in the log. We choose availability here and shout loudly in the
// application log instead.

import { env } from '../lib/env.ts'
import {
  createAuditEntry,
  createAuditEntryOnce,
  auditEntryExists,
  findAuditEntries,
  type AuditEntry,
  type AuditLogFilter,
  type AuditLogPage
} from '../repositories/auditLog.repository.ts'

/**
 * Every action we record. A closed set rather than free strings, so a typo
 * cannot silently create a new category that no alert is watching.
 */
export const AuditAction = {
  LOGIN_SUCCESS: 'LOGIN_SUCCESS',
  LOGIN_FAILED: 'LOGIN_FAILED',
  LOGIN_BLOCKED_RATE_LIMIT: 'LOGIN_BLOCKED_RATE_LIMIT',
  LOGOUT: 'LOGOUT',
  TOKEN_REFRESHED: 'TOKEN_REFRESHED',
  TOKEN_THEFT_DETECTED: 'TOKEN_THEFT_DETECTED',
  PASSWORD_REHASHED: 'PASSWORD_REHASHED',
  /** An invited user set their first password. */
  PASSWORD_SET: 'PASSWORD_SET',
  /** An existing user changed their password via a reset link. */
  PASSWORD_RESET: 'PASSWORD_RESET',
  /** A set-password link was issued and emailed. Filed under no organization. */
  INVITE_SENT: 'INVITE_SENT',
  /** An activated login was told "you are a customer of …, log in as usual" —
   *  no link, no credential. Filed under no organization. */
  LOGIN_REMINDER_SENT: 'LOGIN_REMINDER_SENT',
  CLIENT_CREATED: 'CLIENT_CREATED',
  CLIENT_UPDATED: 'CLIENT_UPDATED',
  INVOICE_CREATED: 'INVOICE_CREATED',
  /** An issued invoice's PDF was stored in the archive; details hold its
   *  sha256 and size. No acting user (it happens at issue, or on a first
   *  download by anyone allowed to see it). The record of the hash OUTSIDE
   *  the archive: a stored file that no longer matches it was changed. */
  DOCUMENT_ARCHIVED: 'DOCUMENT_ARCHIVED',
  INVOICE_SENT: 'INVOICE_SENT',
  INVOICE_DELETED: 'INVOICE_DELETED',
  PAYMENT_LINK_CREATED: 'PAYMENT_LINK_CREATED',
  /** A link that should be dead may still be payable. resourceId is the
   *  Stripe session — expire it by hand in the Stripe dashboard. */
  PAYMENT_LINK_EXPIRE_FAILED: 'PAYMENT_LINK_EXPIRE_FAILED',
  /** No acting user — Stripe told us, not a person. */
  PAYMENT_RECEIVED: 'PAYMENT_RECEIVED',
  /** Money arrived for an invoice that was not open. Needs a human and a refund. */
  PAYMENT_UNAPPLIED: 'PAYMENT_UNAPPLIED',
  /** No acting user — the scheduler, not a person. */
  INVOICE_OVERDUE: 'INVOICE_OVERDUE',
  CREDIT_NOTE_ISSUED: 'CREDIT_NOTE_ISSUED',
  REMINDER_SENT: 'REMINDER_SENT',
  REPORT_EXPORTED: 'REPORT_EXPORTED',
  /** No acting user — an operator ran `bun run org:create`. */
  ORGANIZATION_CREATED: 'ORGANIZATION_CREATED',
  /** An admin changed their own company's details: the seller on every
   *  draft and every invoice issued from now on. */
  ORGANIZATION_UPDATED: 'ORGANIZATION_UPDATED',
  /** No acting user — an operator ran `bun run org:rename`. The company's
   *  name is operator-only (owner's decision, round 7); details holds
   *  from → to. Filed under the organization, so its admins see it. */
  ORGANIZATION_CHANGED: 'ORGANIZATION_CHANGED',
  /** No acting user — an operator ran `bun run seed`. The only way an ADMIN
   *  comes into existence, so every one of them leaves this row. */
  ADMIN_CREATED: 'ADMIN_CREATED'
} as const

export type AuditActionType = (typeof AuditAction)[keyof typeof AuditAction]

export const AuditResource = {
  USER: 'User',
  CLIENT: 'Client',
  REFRESH_TOKEN: 'RefreshToken',
  INVOICE: 'Invoice',
  /** A Stripe checkout session; resourceId is its cs_… id. */
  CHECKOUT_SESSION: 'CheckoutSession',
  ORGANIZATION: 'Organization'
} as const

export type AuditInput = Omit<AuditEntry, 'action' | 'resource' | 'organizationId'> & {
  action: AuditActionType
  resource: string
  /**
   * REQUIRED, even though null is allowed. Optional would let a call site
   * forget it and file the event under no organization — invisible to that
   * organization's admin, forever, since audit rows are never updated. As a
   * required key, every call site had to decide, and the compiler found them
   * all. null means "belongs to no organization": an unknown email's failed
   * login, a customer's own login (ADR 56).
   */
  organizationId: string | null
}

/**
 * Records an event. Never throws.
 *
 * Callers do not await this for correctness — they await it so the row is
 * written before the response goes out, but a failure here is swallowed.
 *
 * The console.error is deliberate rather than a silent catch: losing audit
 * rows is a serious operational problem, and it must be visible in the
 * application log even though it does not fail the request.
 */
export async function record(input: AuditInput): Promise<void> {
  try {
    await createAuditEntry(forStorage(input))
  } catch (error) {
    // Never rethrow. See rule 2 above.
    console.error('[audit] failed to write audit entry', {
      action: input.action,
      resource: input.resource,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

/**
 * The demo publishes its audit log to anyone who clicks "admin". An IP
 * address, a browser string and a typed-in email are personal data under
 * GDPR, and a visitor who mistypes their own address into the demo login
 * must not find it on a public screen. So the demo records WHAT happened
 * and WHO (by account), never from where.
 */
function forStorage<T extends AuditInput>(input: T): T {
  return env.DEMO_MODE ? { ...input, ipAddress: null, userAgent: null, email: null } : input
}

/**
 * Records an event that happens once per record — exactly once, however
 * many requests race to record it. True when this call wrote the row;
 * false when it was already there, or when the write failed (logged, never
 * thrown: rule 2, as for record()).
 */
export async function recordOnce(input: AuditInput & { resourceId: string }): Promise<boolean> {
  try {
    return await createAuditEntryOnce(forStorage(input))
  } catch (error) {
    console.error('[audit] failed to write audit entry', {
      action: input.action,
      resource: input.resource,
      error: error instanceof Error ? error.message : String(error)
    })
    return false
  }
}

/** Whether an event has been recorded for a record in an organization. */
export async function isRecorded(organizationId: string | null, action: string, resourceId: string): Promise<boolean> {
  return auditEntryExists(organizationId, action, resourceId)
}

/**
 * Reads a page of one organization's log. Admin only — enforced on the route,
 * and the organization is the admin's own, from the verified token.
 *
 * Deliberately thin. The log is read through the same repository that writes
 * it, and that repository has no update or delete. Reading it does not
 * change it. Rows filed under no organization — failed logins for unknown
 * addresses, invites, a customer's own actions — are in no admin's view;
 * they are for the operator, in the database.
 */
export async function listAuditEntries(
  organizationId: string,
  filter: AuditLogFilter
): Promise<AuditLogPage> {
  return findAuditEntries(organizationId, filter)
}
