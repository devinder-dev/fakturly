// guard.ts — which organizations the demo's nightly wipe may delete.
//
// Kept apart from seed.ts, with no imports, so that the operator's
// org:create command and the unit tests can read these rules without
// loading the whole seed (and its database, Redis and PDF renderer).
//
// The wipe deletes every organization's data. That is the demo's point and
// a disaster anywhere else, so it refuses — everywhere, by default (round
// 10) — while an organization exists whose organisationsnummer is not one
// of these. ADR 56, phase 6 and round 10.

/** The organisationsnummer of each demo company, as the schema stores it. */
export const DEMO_ORG_NUMBER = {
  fakturlyDemo: '559123-4561',
  bergstrom: '559214-8067'
} as const

export const DEMO_ORG_NUMBERS: readonly string[] = Object.values(DEMO_ORG_NUMBER)

/**
 * May the wipe delete organizations the demo did not seed?
 *
 * Never in production — nothing there may switch the refusal off (env.ts
 * also refuses to start with the flag set). Elsewhere only when asked
 * explicitly, by the caller (`allowUnknownOrganizations`, the tests) or by
 * the developer (`ALLOW_WIPE_UNKNOWN_ORGS=1`, a local database full of test
 * companies). The default is no: a `bun run seed:demo` that a developer
 * points at a shared or real database must refuse, not wipe — NODE_ENV
 * defaults to development, so a guard that was on "in production" only was
 * off exactly there.
 */
export function mayWipeUnknownOrganizations(context: {
  production: boolean
  allowUnknownOrganizations?: boolean
  envFlag: boolean
}): boolean {
  if (context.production) return false
  return context.allowUnknownOrganizations === true || context.envFlag
}

/**
 * The operator's org:create refuses the demo's numbers (round 10): an
 * organization the operator creates is a real one, and one that carried a
 * demo number would count as demo — and be wiped at 03:00.
 */
export function isDemoOrgNumber(orgNumber: string): boolean {
  return DEMO_ORG_NUMBERS.includes(orgNumber)
}
