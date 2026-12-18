// user.repository.ts — database queries for User. Nothing else.
//
// No business rules here. This layer does not decide whether a login should
// succeed; it only fetches and writes rows. That keeps the rules in one place
// (the service) and makes them testable without a database.

import { prisma } from '../lib/prisma.ts'
import type { Role } from '../generated/prisma/client.ts'

/** The shape the auth flow needs. Deliberately narrow — see select below. */
export type AuthUser = {
  id: string
  email: string
  password: string
  role: Role
  /** Read on every login AND every refresh — the token's `org` claim is
   *  always minted from this row, never copied from an older token. Null for
   *  a customer login, which belongs to no organization (ADR 56). */
  organization: { id: string; name: string } | null
  /** When the owner chose a password; null while a provisioned login is
   *  still pending. Login uses it to correct a wrong NULL (see login()). */
  passwordSetAt: Date | null
}

const authUserSelect = {
  id: true,
  email: true,
  password: true,
  role: true,
  organization: { select: { id: true, name: true } },
  passwordSetAt: true
} as const

/**
 * Looks up a user by email for the login flow.
 *
 * `select` is explicit rather than returning the whole row. Two reasons:
 * we do not want to accidentally carry extra columns into a log line or a
 * response, and adding a sensitive column to the schema later must not
 * silently start leaking it through here.
 *
 * Email is stored lowercase (the Zod schema normalises it), so a plain
 * equality match is correct.
 */
export async function findAuthUserByEmail(email: string): Promise<AuthUser | null> {
  return prisma.user.findUnique({ where: { email }, select: authUserSelect })
}

export async function findAuthUserById(id: string): Promise<AuthUser | null> {
  return prisma.user.findUnique({ where: { id }, select: authUserSelect })
}

/**
 * The organization a user's actions are filed under in the audit log: the
 * staff member's own, or null for a customer login (and for an unknown id).
 */
export async function findOrganizationIdOfUser(id: string): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { id }, select: { organizationId: true } })
  return user?.organizationId ?? null
}

/**
 * Stores a password the user CHOSE — redeeming an invite or a reset link —
 * and records when. The first such moment activates a provisioned login.
 */
export async function setChosenPassword(userId: string, passwordHash: string): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { password: passwordHash, passwordSetAt: new Date() }
  })
}

/**
 * Records that a login is activated, unless it already is. True when this
 * call wrote it.
 *
 * For login() only, which has just proved the caller knows the password.
 * The condition is in the WHERE, not checked beforehand: two logins at once
 * write it once, and a date that is already there is never moved.
 */
export async function markPasswordSetIfUnset(userId: string, at: Date): Promise<boolean> {
  const updated = await prisma.user.updateMany({
    where: { id: userId, passwordSetAt: null },
    data: { passwordSetAt: at }
  })
  return updated.count > 0
}

/**
 * Replaces a user's password hash, leaving passwordSetAt alone.
 *
 * For the silent upgrade of an old hash to stronger Argon2id parameters
 * after a successful login: the same password, a better hash — not a new
 * choice, so not an activation.
 */
export async function updatePasswordHash(
  userId: string,
  passwordHash: string
): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { password: passwordHash }
  })
}

/** The admins of one organization, for notices about the organization. */
export async function findAdminsOfOrganization(
  organizationId: string
): Promise<Array<{ id: string; email: string }>> {
  return prisma.user.findMany({
    where: { organizationId, role: 'ADMIN' },
    select: { id: true, email: true },
    orderBy: { createdAt: 'asc' }
  })
}

/**
 * When each of these logins was created, for the ones that exist.
 *
 * The demo's boot catch-up (demo/catchUp.ts) reads its own accounts with
 * this: every reset deletes and recreates them, so their createdAt is the
 * moment of the last reset. A missing email is simply absent from the
 * result; the caller decides what a gap means.
 */
export async function findCreatedAtByEmails(emails: readonly string[]): Promise<{ email: string; createdAt: Date }[]> {
  return prisma.user.findMany({
    where: { email: { in: [...emails] } },
    select: { email: true, createdAt: true }
  })
}
