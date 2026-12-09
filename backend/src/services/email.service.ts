// email.service.ts — composes the emails Fakturly sends, and records them.
//
// The transport lives in lib/mailer.ts. This file decides what a message says
// and makes sure the attempt is written to EmailLog either way.
//
// Every send is recorded, INCLUDING failures. A reminder we failed to send is
// precisely the thing you need to know about — "we emailed them" is a claim
// that gets made in disputes, and it should be backed by a row.

import { sendEmail } from '../lib/mailer.ts'
import { prisma } from '../lib/prisma.ts'
import { formatOre } from '../lib/money.ts'
import type { EmailType } from '../generated/prisma/client.ts'

/**
 * The company an email speaks for (ADR 56, phase 4). Every invoice email is
 * from a SELLER, and a customer of two sellers must be able to tell whose
 * invoice this is — "Faktura 2026-0001 från Fakturly" no longer says.
 *
 * name: as printed on the invoice (its frozen seller), so the email and the
 * PDF agree. replyTo: the organization's CURRENT address — a reply is
 * operational, and last year's inbox may no longer be read.
 */
export type Seller = {
  name: string
  /** Printed beside the name in every signature. A name is editable and
   *  can imitate another company; the organisationsnummer cannot (ADR 56). */
  orgNumber: string
  replyTo: string
}

/** The closing lines of every email a seller sends through us. */
function signature(seller: Seller): string[] {
  return ['Vänliga hälsningar,', seller.name, `Org.nr ${seller.orgNumber}`]
}

/**
 * The Seller for an email about an invoice: its frozen name (null only on a
 * draft, which is never emailed — the organization's name stands in) and the
 * organization's current address for replies.
 */
export function sellerOf(
  invoice: { sellerName: string | null; sellerOrgNumber: string | null },
  organization: { name: string; orgNumber: string; email: string }
): Seller {
  return {
    name: invoice.sellerName ?? organization.name,
    orgNumber: invoice.sellerOrgNumber ?? organization.orgNumber,
    replyTo: organization.email
  }
}

type LoggedSend = {
  to: string
  subject: string
  text: string
  replyTo?: string | undefined
  type: EmailType
  userId?: string | undefined
  invoiceId?: string | undefined
}

/**
 * Sends and records. Never throws.
 *
 * A mail server being unreachable must not roll back the operation that
 * triggered the email — provisioning a client should not fail because Resend
 * was briefly down. The client exists; the invite can be resent.
 */
async function sendAndLog(message: LoggedSend): Promise<boolean> {
  const result = await sendEmail({
    to: message.to,
    subject: message.subject,
    text: message.text,
    replyTo: message.replyTo
  })

  try {
    await prisma.emailLog.create({
      data: {
        recipient: message.to,
        type: message.type,
        providerMessageId: result.messageId,
        userId: message.userId ?? null,
        invoiceId: message.invoiceId ?? null
      }
    })
  } catch (error) {
    // Losing the log row is bad, but not a reason to fail the request.
    console.error('[email] failed to write EmailLog', {
      type: message.type,
      error: error instanceof Error ? error.message : String(error)
    })
  }

  if (result.error) {
    console.error('[email] send failed', { type: message.type, error: result.error })
  }

  return result.messageId !== null
}

// ─────────────────────────────────────────────────────────────

/**
 * The invite a newly provisioned client receives.
 *
 * Note what is NOT in it: a password. The account has a random one nobody
 * knows, and this link is how the client chooses their own. Emailing a
 * temporary password would put a working credential in an inbox, a mail
 * server's logs, and every backup of both — for as long as the mailbox exists.
 */
export async function sendInviteEmail(params: {
  to: string
  clientName: string
  /** Who invited them. Without it the email is from "Fakturly", a name the
   * customer has never heard of — which reads exactly like phishing. */
  seller: Seller
  setPasswordUrl: string
  expiresAt: Date
  userId: string
}): Promise<boolean> {
  const expires = params.expiresAt.toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' })

  return sendAndLog({
    to: params.to,
    type: 'INVITE',
    userId: params.userId,
    // NO Reply-To, deliberately. This email carries a live set-password
    // link, and mail programs quote the original in a reply: a customer
    // answering "who are you?" would hand the link to whoever reads the
    // Reply-To address — an address the seller sets itself. A seller must
    // never be able to obtain a credential for a login other sellers share
    // (phase-4 audit, H1). The seller's contact goes in the text instead.
    subject: `${params.seller.name} har bjudit in dig till Fakturly — välj ditt lösenord`,
    text: [
      `Hej ${params.clientName},`,
      '',
      `${params.seller.name} har bjudit in dig till Fakturly, där du kan se`,
      'dina fakturor och deras betalningsstatus.',
      '',
      'Välj ditt lösenord här:',
      params.setPasswordUrl,
      '',
      `Länken fungerar till och med ${expires} och kan bara användas en gång.`,
      '',
      'Länken är personlig. Vidarebefordra inte det här mejlet och svara inte på',
      'det — ett svar kan citera länken.',
      '',
      `Frågor om fakturorna? Kontakta ${params.seller.name} (org.nr ${params.seller.orgNumber})`,
      `på ${params.seller.replyTo}.`,
      '',
      'Om du inte väntade dig det här mejlet kan du ignorera det.',
      '',
      'Vänliga hälsningar,',
      'Fakturly'
    ].join('\n')
  })
}

/**
 * Tells an EXISTING login that another seller added them as a customer.
 *
 * Not an invite: the person already has a password, and a set-password link
 * here would let whoever controls this seller's admin account trigger a
 * password change on someone else's login. It only says what changed.
 *
 * loginUrl is null when the address is a staff login elsewhere: one login has
 * one role, so it cannot open the customer portal. The email then says only
 * that invoices from this seller will arrive at this address.
 */
export async function sendCustomerAddedEmail(params: {
  to: string
  clientName: string
  seller: Seller
  loginUrl: string | null
  userId: string
}): Promise<boolean> {
  const organizationName = params.seller.name
  const where = params.loginUrl
    ? [
        'Du har redan ett konto i Fakturly, så du behöver inte göra något —',
        `fakturor från ${organizationName} visas nu när du loggar in med`,
        'ditt vanliga lösenord:',
        params.loginUrl
      ]
    : [`Fakturor från ${organizationName} skickas till den här e-postadressen.`]

  return sendAndLog({
    to: params.to,
    type: 'CUSTOMER_ADDED',
    userId: params.userId,
    replyTo: params.seller.replyTo,
    subject: `${organizationName} har lagt till dig som kund i Fakturly`,
    text: [
      `Hej ${params.clientName},`,
      '',
      `${organizationName} (org.nr ${params.seller.orgNumber}) har lagt till dig som kund.`,
      ...where,
      '',
      'Om du inte känner igen avsändaren kan du ignorera det här mejlet.',
      '',
      'Vänliga hälsningar,',
      'Fakturly'
    ].join('\n')
  })
}

/** Password reset, for a user who asked for one. */
export async function sendPasswordResetEmail(params: {
  to: string
  setPasswordUrl: string
  expiresAt: Date
  userId: string
}): Promise<boolean> {
  const expires = params.expiresAt.toLocaleString('sv-SE')

  return sendAndLog({
    to: params.to,
    type: 'PASSWORD_RESET',
    userId: params.userId,
    subject: 'Återställ ditt lösenord',
    text: [
      'Hej,',
      '',
      'Du har begärt att återställa ditt lösenord. Välj ett nytt här:',
      params.setPasswordUrl,
      '',
      `Länken gäller till ${expires} och kan bara användas en gång.`,
      '',
      'Har du inte begärt detta behöver du inte göra något — ditt nuvarande',
      'lösenord fortsätter att gälla.',
      '',
      'Vänliga hälsningar,',
      'Fakturly'
    ].join('\n')
  })
}

/**
 * A gentle nudge before or around the due date.
 *
 * Deliberately does not mention consequences. This is the "you may have
 * missed this" email, and treating a customer as delinquent before they
 * actually are is how you lose one.
 */
export async function sendReminderEmail(params: {
  to: string
  clientName: string
  seller: Seller
  invoiceNumber: string
  /** Everything owed now: gross, interest and any reminder fee. */
  amountOre: number
  /** The statutory fee, when one has been charged. Stated on its own line. */
  reminderFeeOre: number
  lateFeeOre: number
  currency: string
  dueDate: Date
  invoiceId: string
}): Promise<boolean> {
  const overdue = params.dueDate.getTime() < Date.now()

  return sendAndLog({
    to: params.to,
    type: 'REMINDER',
    replyTo: params.seller.replyTo,
    invoiceId: params.invoiceId,
    subject: `Påminnelse: faktura ${params.invoiceNumber} från ${params.seller.name}`,
    text: [
      `Hej ${params.clientName},`,
      '',
      overdue
        ? `Faktura ${params.invoiceNumber} förföll ${params.dueDate.toLocaleDateString('sv-SE')} och är ännu inte betald.`
        : `En vänlig påminnelse om faktura ${params.invoiceNumber}, som förfaller ${params.dueDate.toLocaleDateString('sv-SE')}.`,
      '',
      `Att betala: ${formatOre(params.amountOre, params.currency)}`,
      ...(params.lateFeeOre > 0
        ? [`varav dröjsmålsränta: ${formatOre(params.lateFeeOre, params.currency)}`]
        : []),
      ...(params.reminderFeeOre > 0
        ? [`varav påminnelseavgift: ${formatOre(params.reminderFeeOre, params.currency)}`]
        : []),
      '',
      ...(params.reminderFeeOre > 0
        ? [
            'Påminnelseavgiften är lagstadgad (lag 1981:739 om ersättning för',
            'inkassokostnader) och angavs som villkor på fakturan.',
            ''
          ]
        : []),
      'Har du redan betalat kan du bortse från det här mejlet.',
      '',
      ...signature(params.seller)
    ].join('\n')
  })
}

/**
 * Sent once, when an invoice first becomes overdue.
 *
 * States the interest explicitly rather than just the new total. A customer
 * who sees a number that changed without explanation disputes it; one who can
 * read where it came from usually pays it.
 */
export async function sendOverdueNoticeEmail(params: {
  to: string
  clientName: string
  seller: Seller
  invoiceNumber: string
  amountOre: number
  lateFeeOre: number
  currency: string
  dueDate: Date
  invoiceId: string
}): Promise<boolean> {
  return sendAndLog({
    to: params.to,
    type: 'OVERDUE_NOTICE',
    replyTo: params.seller.replyTo,
    invoiceId: params.invoiceId,
    subject: `Förfallen faktura ${params.invoiceNumber} från ${params.seller.name}`,
    text: [
      `Hej ${params.clientName},`,
      '',
      `Faktura ${params.invoiceNumber} förföll ${params.dueDate.toLocaleDateString('sv-SE')}`,
      'och är ännu inte betald.',
      '',
      `Att betala: ${formatOre(params.amountOre, params.currency)}`,
      ...(params.lateFeeOre > 0
        ? [`varav dröjsmålsränta: ${formatOre(params.lateFeeOre, params.currency)}`]
        : []),
      '',
      'Dröjsmålsränta utgår enligt räntelagen med referensräntan plus åtta',
      'procentenheter och löper per dag tills betalning sker.',
      '',
      'Har du redan betalat, eller stämmer något inte, hör gärna av dig.',
      '',
      ...signature(params.seller)
    ].join('\n')
  })
}

/**
 * Confirms a payment we received.
 *
 * Sent from the webhook handler, so it fires when the money actually arrives
 * rather than when the client clicks "pay" — those are different moments, and
 * only the second one is true.
 */
export async function sendPaymentConfirmationEmail(params: {
  to: string
  clientName: string
  seller: Seller
  invoiceNumber: string
  amountOre: number
  currency: string
  invoiceId: string
}): Promise<boolean> {
  return sendAndLog({
    to: params.to,
    type: 'PAYMENT_CONFIRMED',
    replyTo: params.seller.replyTo,
    invoiceId: params.invoiceId,
    subject: `Betalning mottagen — faktura ${params.invoiceNumber} från ${params.seller.name}`,
    text: [
      `Hej ${params.clientName},`,
      '',
      `Tack! Vi har tagit emot din betalning för faktura ${params.invoiceNumber}.`,
      '',
      `Belopp: ${formatOre(params.amountOre, params.currency)}`,
      '',
      'Fakturan är nu markerad som betald. Du behöver inte göra något mer.',
      '',
      ...signature(params.seller)
    ].join('\n')
  })
}

/** Sent when an invoice is issued. */
export async function sendInvoiceEmail(params: {
  to: string
  clientName: string
  seller: Seller
  invoiceNumber: string
  grossTotalOre: number
  currency: string
  dueDate: Date
  invoiceId: string
}): Promise<boolean> {
  return sendAndLog({
    to: params.to,
    type: 'INVOICE_SENT',
    replyTo: params.seller.replyTo,
    invoiceId: params.invoiceId,
    subject: `Faktura ${params.invoiceNumber} från ${params.seller.name}`,
    text: [
      `Hej ${params.clientName},`,
      '',
      `Här kommer faktura ${params.invoiceNumber}.`,
      '',
      `Att betala: ${formatOre(params.grossTotalOre, params.currency)}`,
      `Förfallodatum: ${params.dueDate.toLocaleDateString('sv-SE')}`,
      '',
      'Du kan se fakturan när du loggar in i Fakturly.',
      '',
      ...signature(params.seller)
    ].join('\n')
  })
}

/**
 * The company's email or bankgiro changed — the full notice, to an ADMIN
 * (phase-4 audit M1). From → to: they belong to the company and the values
 * are its own. Whoever changed them may be someone with a stolen session
 * redirecting payments; the other admins are who would notice.
 */
export async function sendChangeNoticeToAdmin(params: {
  to: string
  organizationName: string
  orgNumber: string
  changes: Array<{ label: string; from: string; to: string }>
  changedAt: Date
  userId?: string | undefined
}): Promise<boolean> {
  const when = params.changedAt.toLocaleString('sv-SE', { timeZone: 'Europe/Stockholm' })

  return sendAndLog({
    to: params.to,
    type: 'ORGANIZATION_CHANGED',
    userId: params.userId,
    subject: `Företagsuppgifterna för ${params.organizationName} har ändrats`,
    text: [
      'Hej,',
      '',
      `Företagsuppgifterna för ${params.organizationName} (org.nr ${params.orgNumber}) ändrades ${when}:`,
      '',
      ...params.changes.map((change) => `${change.label}: ${change.from} → ${change.to}`),
      '',
      'Ändringen gäller fakturor som skickas från och med nu. Redan skickade',
      'fakturor behåller de uppgifter de skickades med.',
      '',
      'Var det inte ni? Logga in, ändra tillbaka uppgifterna och byt lösenord.',
      'Ändringen finns i revisionsloggen med vem som gjorde den och när.',
      '',
      'Vänliga hälsningar,',
      'Fakturly'
    ].join('\n')
  })
}

/**
 * The same change, told to the company's PREVIOUS address (round 7).
 *
 * Nothing in it was typed by an admin: not the new values, not even the
 * company name — only the organisationsnummer (which no admin can change),
 * the NAMES of the fields that changed (our fixed labels), and what to do.
 * The previous address was itself chosen by an admin; a notice carrying
 * admin text would let one mail anything to anyone, from our domain.
 */
export async function sendChangeNoticeToPreviousAddress(params: {
  to: string
  orgNumber: string
  fields: string[]
  changedAt: Date
}): Promise<boolean> {
  const when = params.changedAt.toLocaleString('sv-SE', { timeZone: 'Europe/Stockholm' })

  return sendAndLog({
    to: params.to,
    type: 'ORGANIZATION_CHANGED',
    subject: `Företagsuppgifterna för org.nr ${params.orgNumber} har ändrats i Fakturly`,
    text: [
      'Hej,',
      '',
      `Den här adressen var e-postadress för företaget med org.nr ${params.orgNumber} i Fakturly.`,
      `Följande uppgifter ändrades ${when}:`,
      '',
      ...params.fields.map((field) => `- ${field}`),
      '',
      'Om ändringen var avsedd behöver du inte göra något.',
      '',
      'Om den inte var det: be företagets administratör att logga in, kontrollera',
      'uppgifterna i inställningarna och byta lösenord. Ändringen finns i',
      'revisionsloggen med vem som gjorde den och när.',
      '',
      'Vänliga hälsningar,',
      'Fakturly'
    ].join('\n')
  })
}
