// sendLimits.service.ts — how many emails a seller can make us send.
//
// Every email a tenant can trigger goes out from Fakturly's own verified
// domain. A seller turned phisher — or an admin session in the wrong hands —
// must not be able to use us to mail strangers in bulk: the provider would
// suspend the account, and EVERY tenant's invoices would stop going out.
// So every path from a seller's click to an email to someone else passes a
// counter here (ADR 56, phase 4 and round 7).

import { redis } from '../lib/redis.ts'
import { RateLimitError } from '../lib/errors.ts'

/**
 * Counts one hit in a fixed window, atomically.
 *
 * One Lua script, because Redis runs a script as a single step: INCR and the
 * expiry can never be separated. Done as two commands, a crash or a lost
 * connection between them leaves a counter with no expiry — one that never
 * resets and refuses the seller for ever. The script also sets an expiry on
 * every call where the key has none, so even a counter left behind by an
 * older version heals on its next use.
 *
 * The window is fixed: started by the first hit, not extended by later ones,
 * so a client that retries automatically is not locked out indefinitely.
 */
const COUNT_IN_WINDOW = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`

async function countInWindow(key: string, windowSeconds: number): Promise<{ count: number; ttl: number }> {
  const result: unknown = await redis.eval(COUNT_IN_WINDOW, 1, key, String(windowSeconds))
  // Fails closed: an answer that is not two positive integers is an error
  // (a 500), never a request waved through uncounted.
  if (
    !Array.isArray(result) ||
    !Number.isInteger(result[0]) ||
    !Number.isInteger(result[1]) ||
    (result[0] as number) < 1
  ) {
    throw new Error(`Rate counter ${key} returned ${JSON.stringify(result)}`)
  }
  return { count: result[0] as number, ttl: result[1] as number }
}

/**
 * Spends one from a budget, or throws 429 with the window's REAL remaining
 * time as Retry-After.
 */
export async function spend(
  key: string,
  limit: number,
  windowSeconds: number,
  message?: string
): Promise<void> {
  const { count, ttl } = await countInWindow(key, windowSeconds)
  if (count > limit) throw new RateLimitError(ttl > 0 ? ttl : windowSeconds, message)
}

/** The UTC day, as part of a key: one budget per organization per day. */
const today = () => new Date().toISOString().slice(0, 10)
const TWO_DAYS = 2 * 24 * 60 * 60

/**
 * Emails a seller can make us send to people it names, per day (audit M2,
 * round 7): an invite or "you are now a customer" from POST /clients, a
 * resent invite, a payment reminder. Counted BEFORE anything is created or
 * sent — over the cap, nothing happens. Generous for real work: a small
 * business adds a handful of customers and chases a handful of invoices a
 * day.
 *
 * Not counted: the email that goes with sending an invoice. Each one issues
 * a numbered document in the seller's bookkeeping, to a customer already
 * counted when it was added — and month-end billing of a few hundred
 * customers is ordinary work this cap must not block.
 */
export const CUSTOMER_EMAILS_PER_DAY = 200

export async function spendCustomerEmail(organizationId: string): Promise<void> {
  await spend(
    `fakturly:org:customer-emails:${organizationId}:${today()}`,
    CUSTOMER_EMAILS_PER_DAY,
    TWO_DAYS,
    'Dagens gräns för e-post till kunder är nådd. Försök igen i morgon.'
  )
}

/**
 * Notices of a changed company email or bankgiro, per organization per day.
 *
 * Small, because the notice goes to the PREVIOUS company address, which an
 * admin chose earlier: change the address to a stranger's, change it again,
 * and the stranger gets a notice. Five a day is more than any real company
 * changes its details; beyond it, the change is still saved and audited —
 * only the email is skipped (and logged as an error).
 */
export const CHANGE_NOTICES_PER_DAY = 5

/** True when a notice may go out; false when today's budget is spent. */
export async function spendChangeNotice(organizationId: string): Promise<boolean> {
  const { count } = await countInWindow(`fakturly:org:change-notices:${organizationId}:${today()}`, TWO_DAYS)
  return count <= CHANGE_NOTICES_PER_DAY
}
