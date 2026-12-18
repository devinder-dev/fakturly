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

/** Seconds until the next UTC midnight, when every daily budget resets. */
export function secondsUntilTomorrow(now = new Date()): number {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  return Math.max(1, Math.ceil((midnight - now.getTime()) / 1000))
}

/**
 * Spends one from TODAY's budget. The day is in the key, so the budget
 * resets at UTC midnight; the key itself lives two days so it outlasts the
 * day whatever time it was first used. Retry-After is therefore the time to
 * midnight — the key's own TTL (up to 48 h) would tell the seller to wait
 * up to a day longer than it has to (security audit, round 7).
 */
async function spendToday(key: string, limit: number, message: string): Promise<void> {
  const { count } = await countInWindow(key, TWO_DAYS)
  if (count > limit) throw new RateLimitError(secondsUntilTomorrow(), message)
}

/**
 * Emails a seller can make us send to people it names, per day (audit M2,
 * round 7): an invite or "you are now a customer" from POST /clients, a
 * resent invite, a payment reminder. Counted BEFORE anything is created or
 * sent — over the cap, nothing happens. Generous for real work: a small
 * business adds a handful of customers and chases a handful of invoices a
 * day.
 *
 * The email that goes with sending an invoice has budgets of its own,
 * below: month-end billing of a few hundred customers is ordinary work this
 * cap must not block.
 */
export const CUSTOMER_EMAILS_PER_DAY = 200

export async function spendCustomerEmail(organizationId: string): Promise<void> {
  await spendToday(
    `fakturly:org:customer-emails:${organizationId}:${today()}`,
    CUSTOMER_EMAILS_PER_DAY,
    'Dagens gräns för e-post till kunder är nådd. Försök igen i morgon.'
  )
}

/**
 * Invoice emails — each send of an invoice emails its customer (round-7
 * security audit, M1). Uncounted, "create invoice, send, repeat" mailed one
 * address as fast as the request limit allowed, from our domain, opening
 * with a customer name the seller had typed. Two budgets, counted BEFORE
 * the invoice is issued, so over either one nothing is issued:
 *
 * - per customer, 20 a day: invoicing per delivery is real, twenty
 *   deliveries to one customer in a day is not — and a stranger's inbox
 *   gets at most this many;
 * - per organization, 1,000 a day: month-end billing of hundreds of
 *   customers fits; a flood does not.
 *
 * The customer's cap is checked first, so a flood at one address does not
 * use up the organization's budget for its real customers. The overdue
 * notice the nightly job sends is not counted: one per invoice, ever, so
 * it is bounded by these.
 */
export const INVOICE_EMAILS_PER_CUSTOMER_PER_DAY = 20
export const INVOICE_EMAILS_PER_DAY = 1_000

export async function spendInvoiceEmail(organizationId: string, clientId: string): Promise<void> {
  const day = today()
  await spendToday(
    `fakturly:org:invoice-emails:${organizationId}:client:${clientId}:${day}`,
    INVOICE_EMAILS_PER_CUSTOMER_PER_DAY,
    'Dagens gräns för fakturor till den här kunden är nådd. Fakturan har inte skickats. Försök igen i morgon.'
  )
  await spendToday(
    `fakturly:org:invoice-emails:${organizationId}:${day}`,
    INVOICE_EMAILS_PER_DAY,
    'Dagens gräns för skickade fakturor är nådd. Fakturan har inte skickats. Försök igen i morgon.'
  )
}

/**
 * Notices of a changed company email or bankgiro, per organization per day.
 *
 * Only the notice to the PREVIOUS company address is counted: that address
 * was chosen by an admin earlier — change it to a stranger's, change it
 * again, and the stranger gets a notice. Admins' own notices are never
 * skipped (their accounts are made by the operator, so they are no one's
 * stranger — and a sixth bankgiro change must not go unnoticed). Five a day
 * is more than any real company changes its details; beyond it, the change
 * is still saved and audited, the previous address is not mailed, and that
 * is logged as an error.
 */
export const CHANGE_NOTICES_PER_DAY = 5

/** True when a notice may go out; false when today's budget is spent. */
export async function spendChangeNotice(organizationId: string): Promise<boolean> {
  const { count } = await countInWindow(`fakturly:org:change-notices:${organizationId}:${today()}`, TWO_DAYS)
  return count <= CHANGE_NOTICES_PER_DAY
}
