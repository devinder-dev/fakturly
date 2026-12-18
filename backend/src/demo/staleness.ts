// staleness.ts — is the demo's data old enough to rebuild now?
//
// The nightly reset (03:00 Stockholm, scheduler.ts) only fires while the
// process is awake. Render's free instance sleeps after 15 minutes without
// traffic, so in practice it never is: the live demo went unreset from
// 2026-10-12 to 2026-12-18, and the second demo company never appeared.
// So on every boot in DEMO_MODE, catchUp.ts asks this rule whether the data
// is stale, and queues one reset if it is.
//
// Pure on purpose (no database, no clock of its own): every boundary can be
// tested with fixed instants, the way guard.ts is.

const ZONE = 'Europe/Stockholm'
/** The nightly reset's hour (DEMO_RESET_CRON in scheduler.ts). */
const DEMO_DAY_STARTS_AT_HOUR = 3
const HOUR_MS = 60 * 60 * 1000

// Built once: constructing an Intl formatter is far slower than using one.
const stockholmDateParts = new Intl.DateTimeFormat('en-US', {
  timeZone: ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
})

/** The Stockholm calendar date an instant falls on, as YYYY-MM-DD. */
function stockholmDate(instant: Date): string {
  // formatToParts, not a locale's whole string: the order and separators of
  // a formatted date are ICU's choice and have changed between versions.
  const parts = stockholmDateParts.formatToParts(instant)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

/**
 * The demo day an instant belongs to: a calendar day that turns at 03:00
 * Stockholm instead of midnight, the moment the nightly reset is due.
 * 2026-12-19 02:59 Stockholm is still demo day 2026-12-18.
 *
 * Shifting back three real hours is exact on every night but the two DST
 * nights, when the turn moves by an hour (04:00 in March, 02:00 in October).
 * Accepted: at worst one boot rebuilds an hour early or late.
 *
 * YYYY-MM-DD with zero padding, so two demo days compare as strings.
 */
export function demoDayOf(instant: Date): string {
  return stockholmDate(new Date(instant.getTime() - DEMO_DAY_STARTS_AT_HOUR * HOUR_MS))
}

/**
 * Should the demo be rebuilt now?
 *
 * Yes when a 03:00 Stockholm has passed since the last reset, i.e. when the
 * nightly job would have run if the process had been awake. Not "older than
 * 24 hours": the daily keep-awake ping lands at roughly the same time each
 * day, give or take GitHub's delay, so a reset at 07:24 followed by a ping
 * at 07:23 the next day is 23 h 59 min, and a 24-hour rule would skip every
 * second day.
 *
 * @param lastResetAt when the demo was last rebuilt: the oldest createdAt of
 *   the demo logins (catchUp.ts). `null` when one of them is missing, which
 *   means an empty database or a reset that died halfway.
 * @param now the current instant (passed in, so tests control the clock).
 */
export function isDemoStale(lastResetAt: Date | null, now: Date): boolean {
  // A broken demo is the worst thing the landing page can show: rebuild.
  if (lastResetAt === null) return true
  // A lastResetAt in the future (the database clock ahead of ours) falls on
  // the same or a later demo day, so it never counts as stale. Otherwise a
  // clock skew would mean a wipe on every boot.
  return demoDayOf(lastResetAt) < demoDayOf(now)
}
