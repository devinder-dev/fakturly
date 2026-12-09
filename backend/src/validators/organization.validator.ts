// organization.validator.ts — Zod schemas for an organization's details.
//
// The Swedish identifiers are NORMALISED here, not just checked. The database
// enforces `orgNumber` unique by comparing strings, so "5591234561" and
// "559123-4561" would be two different companies to it — the same business
// registered twice. Every number is therefore stored in one canonical
// spelling, whatever the operator typed.
//
// Every message is Swedish: an admin will see these in the company settings.
// Zod's own defaults ("Invalid input: expected string, received undefined")
// are English, so no check here is left on a default.

import { z } from 'zod'
import { emailSchema } from './auth.validator.ts'
import {
  isValidOrganisationsnummer,
  normalizeOrganisationsnummer
} from '../lib/personnummer.ts'
import { isValidLuhn } from '../lib/ocr.ts'

const stripSpacesAndDashes = (value: string) => value.replace(/[\s-]/g, '')

const ORG_NUMBER_STORED = /^\d{6}-\d{4}$/
const VAT_NUMBER_STORED = /^SE\d{10}01$/

/**
 * One message for "missing", another for "wrong type".
 *
 * Zod reports both as the same issue (invalid_type); only `input` tells them
 * apart. A single message would answer "Ange organisationsnummer" to someone
 * who DID send one, as a number instead of text.
 */
const requiredText = (missing: string, wrongType: string) => ({
  error: (issue: { input?: unknown }) => (issue.input === undefined ? missing : wrongType)
})

/**
 * Newlines, tabs, NUL and the other control characters. The name and the
 * address are printed on every invoice and written into the SIE file's header
 * (#FNAMN), and from phase 4 into emails; in a line-based format a line break
 * inside a field starts a record of its own. lib/sie.ts neutralises them as
 * well — this refuses them at the door, where the admin can still fix them.
 */
//
// Not only control characters (\p{Cc}): also format characters (\p{Cf} —
// a right-to-left override (U+202E) makes the text after it display
// backwards, so a name can read as something it is not;
// zero-width spaces that make two names look identical) and the Unicode line
// and paragraph separators (\p{Zl}, \p{Zp}), which some programs break
// lines on. A company name is printed in email subjects and on invoices,
// where a name that reads differently from what it is, is a phishing tool.
//
// And the characters that are letters to Unicode but print as nothing: the
// Hangul fillers (U+115F, U+1160, U+3164, U+FFA0) and the blank Braille
// pattern (U+2800). None is a format character, so \p{Cf} lets them
// through, yet each makes a name or address look emptier — or more like
// another one — than it is (round 7).
const CONTROL_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0\u2800]/u
const isSingleLine = (text: string) => !CONTROL_CHARACTER.test(text)

/**
 * Organisationsnummer: ten digits, stored as NNNNNN-NNNN.
 *
 * The check itself is lib/personnummer.ts's, shared with every other Swedish
 * identifier: the Luhn check digit (catches a mistyped digit and most swapped
 * pairs) and a third digit of at least 2 (where a personnummer has a month,
 * so the two can never be confused). Only the spelling is decided here:
 * spaces and dashes anywhere are dropped first, so "559123 4561" passes too.
 *
 * Consequence: a sole trader (enskild firma), whose business number IS the
 * owner's personnummer, cannot be a tenant. Fine for the limited companies
 * Fakturly sells to today; accepting both is a deliberate change for later.
 */
export const orgNumberSchema = z
  .string(requiredText('Ange organisationsnummer', 'Ogiltigt organisationsnummer'))
  // Cap BEFORE transforming — no reason to regex a megabyte.
  .max(20, { message: 'Ogiltigt organisationsnummer' })
  .transform(stripSpacesAndDashes)
  .pipe(z.string().regex(/^\d{10}$/, { message: 'Ogiltigt organisationsnummer' }))
  // A pipe of its own: Zod 4 runs every check on a string even after one
  // failed, so in one pipe "123" would get the same message twice.
  .pipe(z.string().refine(isValidOrganisationsnummer, { message: 'Ogiltigt organisationsnummer' }))
  // Runs only when the pipes above passed. If that ever changed, normalize
  // throws a 400 ValidationError with the same message — never a bad value.
  .transform((input) => {
    const digits = normalizeOrganisationsnummer(input)
    return `${digits.slice(0, 6)}-${digits.slice(6)}`
  })

/**
 * Momsregistreringsnummer: "SE" + the ten digits of the organisationsnummer +
 * "01". Stored uppercase without spaces. That it actually matches the
 * organisationsnummer is checked on the whole object below.
 */
export const vatNumberSchema = z
  .string({ message: 'Ogiltigt momsregistreringsnummer' })
  .max(20, { message: 'Ogiltigt momsregistreringsnummer' })
  .transform((value) => value.replace(/\s/g, '').toUpperCase())
  .pipe(z.string().regex(VAT_NUMBER_STORED, { message: 'Ogiltigt momsregistreringsnummer' }))

/**
 * Bankgironummer: seven or eight digits, stored as NNN-NNNN or NNNN-NNNN.
 *
 * The last digit is a Luhn (modulus 10) check digit over the others, as on
 * an OCR reference — so a mistyped digit is caught here, before customers
 * pay a stranger's bankgiro (round 7). The demo's 123-4567 fails it on
 * purpose, so nobody can pay it: the demo seed writes it past this schema.
 */
export const bankgiroSchema = z
  .string({ message: 'Ogiltigt bankgironummer' })
  .max(20, { message: 'Ogiltigt bankgironummer' })
  .transform(stripSpacesAndDashes)
  .pipe(z.string().regex(/^\d{7,8}$/, { message: 'Ogiltigt bankgironummer' }))
  // A pipe of its own, so a wrong length is not also "wrong check digit".
  .pipe(z.string().refine(isValidLuhn, { message: 'Ogiltigt bankgironummer — kontrollsiffran stämmer inte' }))
  .transform((digits) => `${digits.slice(0, -4)}-${digits.slice(-4)}`)

// ── One rule per field, shared by create and update ─────────────
// Two copies would drift: an address refused at creation but accepted by a
// PATCH reaches every invoice PDF and email all the same.

/** The company's name — set by the operator only (org:create, org:rename). */
export const organizationNameSchema = z
  .string(requiredText('Ange företagets namn', 'Ogiltigt namn'))
  .trim()
  .min(1, { message: 'Ange företagets namn' })
  .max(200, { message: 'Namnet får vara högst 200 tecken' })
  .refine(isSingleLine, { message: 'Namnet får inte innehålla radbrytningar, kontrolltecken eller osynliga tecken' })

// Required: a Swedish invoice must state the seller's address.
const addressField = z
  .string(requiredText('Ange företagets adress', 'Ogiltig adress'))
  .trim()
  .min(1, { message: 'Ange företagets adress' })
  .max(300, { message: 'Adressen får vara högst 300 tecken' })
  .refine(isSingleLine, { message: 'Adressen ska stå på en rad, utan radbrytningar, kontrolltecken eller osynliga tecken' })

// Where customers' replies to invoice emails go. Type and length are
// checked here, in Swedish, before the shared emailSchema (whose own type
// and length messages are Zod's English defaults) ever sees it.
const emailField = z
  .string(requiredText('Ange e-postadress', 'Ogiltig e-postadress'))
  .max(254, { message: 'E-postadressen får vara högst 254 tecken' })
  .pipe(emailSchema)

const fSkattField = z.boolean({ message: 'Ange F-skatt som ja eller nej' })

// A sanity bound, not a legal rule — long terms are a business decision.
const paymentTermsDaysField = z
  .number({ message: 'Betalningsvillkoret anges i hela dagar' })
  .int({ message: 'Betalningsvillkoret anges i hela dagar' })
  .min(0, { message: 'Betalningsvillkoret måste vara 0–365 dagar' })
  .max(365, { message: 'Betalningsvillkoret måste vara 0–365 dagar' })

/** The VAT number embeds the organisationsnummer: SE + its ten digits + 01. */
export function vatNumberMatches(vatNumber: string, orgNumber: string): boolean {
  return vatNumber === `SE${orgNumber.replace('-', '')}01`
}

export const createOrganizationSchema = z
  .object(
    {
      name: organizationNameSchema,
      orgNumber: orgNumberSchema,
      // Optional: a business below the VAT threshold has none.
      vatNumber: vatNumberSchema.optional(),
      address: addressField,
      email: emailField,
      // Optional: a business may take card payments only.
      bankgiro: bankgiroSchema.optional(),
      fSkatt: fSkattField.default(true),
      paymentTermsDays: paymentTermsDaysField.default(30)
    },
    { message: 'Ogiltiga företagsuppgifter' }
  )
  .superRefine((org, ctx) => {
    // Zod 4 runs this even when a field above already failed. Comparing a
    // malformed number would add a second, misleading "does not match" on
    // top of the real "invalid format" — so only compare two valid ones.
    if (!org.vatNumber || !VAT_NUMBER_STORED.test(org.vatNumber)) return
    if (!ORG_NUMBER_STORED.test(org.orgNumber)) return

    // A mismatch means one of the two was mistyped, and both end up on
    // every invoice.
    if (!vatNumberMatches(org.vatNumber, org.orgNumber)) {
      ctx.addIssue({
        code: 'custom',
        path: ['vatNumber'],
        message: 'Momsregistreringsnumret matchar inte organisationsnumret'
      })
    }
  })

/** Refuses a field outright: present at all is an error, never ignored. */
const refused = (message: string) =>
  z
    .unknown()
    .refine((value) => value === undefined, { message })
    .optional()

/**
 * PATCH /organization — the admin edits their OWN company's details.
 *
 * Every field optional; only those sent change. Refused outright, not
 * silently dropped — dropping would answer 200 to a change that did not
 * happen:
 *
 *   orgNumber — the legal identity of the company and the key the operator
 *     created the tenant under; a different number is a different company,
 *     i.e. a new tenant.
 *   name — operator-only (owner's decision, round 7). Every email we send for
 *     the seller, from our own domain, carries it: a tenant that could rename
 *     itself "Skatteverket" could phish in our name. The operator renames on
 *     request (`bun run org:rename`), audited as ORGANIZATION_CHANGED.
 *   any key not listed — strict: a misspelt "bankgirot" is a 400 naming no
 *     field, not a 200 that changed nothing.
 *
 * vatNumber, bankgiro: null removes them (no longer VAT-registered; card
 * payments only). Whether a VAT number matches the STORED
 * organisationsnummer is checked by the service, which has it.
 *
 * Changes reach drafts and future invoices only: an issued invoice keeps the
 * seller frozen on it (Invoice.seller*), as the law requires.
 */
export const updateOrganizationSchema = z
  .strictObject(
    {
      name: refused('Företagets namn ändras av Fakturly — kontakta oss om det ska ändras'),
      orgNumber: refused('Organisationsnumret kan inte ändras'),
      vatNumber: vatNumberSchema.nullable().optional(),
      address: addressField.optional(),
      email: emailField.optional(),
      bankgiro: bankgiroSchema.nullable().optional(),
      fSkatt: fSkattField.optional(),
      paymentTermsDays: paymentTermsDaysField.optional()
    },
    {
      error: (issue) =>
        issue.code === 'unrecognized_keys'
          ? 'Okänt fält — bara adress, e-post, momsregistreringsnummer, bankgiro, F-skatt och betalningsvillkor kan ändras'
          : 'Ogiltiga företagsuppgifter'
    }
  )
  .transform(({ orgNumber: _orgNumber, name: _name, ...changes }) => changes)
  .refine((changes) => Object.values(changes).some((value) => value !== undefined), {
    message: 'Ange minst ett fält att ändra'
  })

export type UpdateOrganizationInput = z.infer<typeof updateOrganizationSchema>

export type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>
