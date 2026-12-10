// pdf.service.tsx — the printable invoice: rendered, archived, served.
//
// Sits in the service layer because it decides WHAT goes on the document:
// which buyer and seller (frozen on an issued invoice, current on a draft),
// which reference number and terms. The layout itself is in
// pdf/InvoiceDocument.tsx and knows nothing about the database.
//
// A DRAFT is rendered on every request: it is a preview and still changes.
// An ISSUED invoice or credit note is rendered ONCE, when it is issued, and
// the exact bytes are stored (IssuedDocument; ADR 56, round 7). Every later
// download serves those bytes — the file the customer got, byte for byte,
// whatever has changed since in the data, the template, the fonts or the
// renderer. This replaces ADR 33's "regenerate on every request": the
// snapshots freeze the DATA, but only stored bytes freeze the DOCUMENT.
// Invoices issued before the archive existed are archived on their first
// download, rendered from their snapshots.

import { createHash } from 'node:crypto'
import { renderToBuffer } from '@react-pdf/renderer'
import { InvoiceDocument, type BuyerDetails, type SellerDetails } from '../pdf/InvoiceDocument.tsx'
import { ocrReference } from '../lib/ocr.ts'
import { REMINDER_FEE_ORE } from '../lib/money.ts'
import * as clientRepository from '../repositories/client.repository.ts'
import * as organizationRepository from '../repositories/organization.repository.ts'
import * as issuedDocumentRepository from '../repositories/issuedDocument.repository.ts'
import type { OrganizationRecord } from '../repositories/organization.repository.ts'
import type { ClientRecord } from '../repositories/client.repository.ts'
import type { StoredDocument } from '../repositories/issuedDocument.repository.ts'
import { BusinessRuleError, DocumentUnavailableError, NotFoundError } from '../lib/errors.ts'
import { captureException } from '../lib/sentry.ts'
import { env } from '../lib/env.ts'
import { recordOnce, isRecorded, AuditAction, AuditResource } from './audit.service.ts'
import type { InvoiceRecord } from '../repositories/invoice.repository.ts'

/**
 * Whose name goes on the document (ADR 56, phase 4).
 *
 * An ISSUED invoice prints the seller frozen on it when it was issued, never
 * the organization's current details: it is a legal document, and a company
 * that moves must not rewrite the address on what it sent last year. A DRAFT
 * has not been issued, so it previews the organization as it is now.
 *
 * Throws rather than falling back when an issued invoice has no snapshot.
 * The database's CHECK makes that impossible; if it ever happened, printing
 * today's details on an old invoice would be a silent forgery, and a 500 is
 * the honest answer.
 */
export function sellerFor(invoice: InvoiceRecord, organization: OrganizationRecord): SellerDetails {
  if (invoice.status === 'DRAFT') {
    return {
      name: organization.name,
      address: organization.address,
      orgNumber: organization.orgNumber,
      vatNumber: organization.vatNumber,
      email: organization.email,
      bankgiro: organization.bankgiro,
      fSkatt: organization.fSkatt
    }
  }

  const {
    sellerName: name,
    sellerAddress: address,
    sellerOrgNumber: orgNumber,
    sellerEmail: email,
    sellerFSkatt: fSkatt
  } = invoice
  if (name === null || address === null || orgNumber === null || email === null || fSkatt === null) {
    throw new Error(`Issued invoice ${invoice.id} has no seller snapshot`)
  }
  return {
    name,
    address,
    orgNumber,
    vatNumber: invoice.sellerVatNumber,
    email,
    bankgiro: invoice.sellerBankgiro,
    fSkatt
  }
}

/**
 * Who the document is addressed to (ADR 56, round 7) — the seller's rule,
 * for the buyer: the snapshot once issued, the customer as it is now on a
 * draft. Throws rather than falling back, for the same reason: today's
 * customer details on an old invoice would be a silent forgery.
 */
export function buyerFor(invoice: InvoiceRecord, client: ClientRecord | null): BuyerDetails {
  if (invoice.status === 'DRAFT') {
    if (!client) throw new NotFoundError('Kunden')
    return { name: client.name, address: client.address, email: client.email }
  }

  const { buyerName: name, buyerAddress: address, buyerEmail: email } = invoice
  if (name === null || email === null) {
    throw new Error(`Issued invoice ${invoice.id} has no buyer snapshot`)
  }
  return { name, address, email }
}

/** A date as the calendar in Sweden shows it, whatever the server's zone. */
const STOCKHOLM_DAY = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
})

/**
 * Payment terms in whole days: from the date printed as "Fakturadatum" to
 * the date printed as "Förfallodatum".
 *
 * Counted on the two calendar dates, not on the timestamps: an invoice issued
 * at 15:00 and due at midnight 30 days later is "30 dagar", not 29.4. The
 * stated terms must agree with the two dates printed above them.
 */
export function termsInDays(issueDate: Date, dueDate: Date): number {
  const day = (value: Date) => Date.parse(`${STOCKHOLM_DAY.format(value)}T00:00:00Z`)
  return Math.max(0, Math.round((day(dueDate) - day(issueDate)) / 86_400_000))
}

export type RenderedPdf = {
  bytes: Buffer
  /** Suggested file name, e.g. "faktura-2026-0007.pdf". */
  filename: string
}

/**
 * Renders an invoice live, from the record as it is now.
 *
 * For a DRAFT's preview and for archiving. A download of an issued document
 * goes through documentForDownload, which serves the stored bytes instead.
 *
 * Takes the loaded record rather than an id on purpose. Ownership is decided
 * by invoice.service.getInvoiceForCaller, and this function cannot be reached
 * without going through it — so there is no second copy of the "may this
 * client see this invoice" rule here to drift out of sync.
 */
export async function renderInvoicePdf(invoice: InvoiceRecord): Promise<RenderedPdf> {
  // Only a draft reads the customer record: an issued invoice names the
  // buyer frozen on it. Looked up within the invoice's organization, never
  // by id alone.
  const client =
    invoice.status === 'DRAFT'
      ? await clientRepository.findClientById(invoice.organizationId, invoice.clientId)
      : null
  // The invoice's OWN organization — never the caller's. A customer of two
  // sellers downloading seller B's invoice must get B on it.
  const organization = await organizationRepository.findOrganizationById(invoice.organizationId)
  if (!organization) {
    throw new NotFoundError('Organisationen')
  }

  const bytes = await renderToBuffer(
    <InvoiceDocument
      invoice={invoice}
      client={buyerFor(invoice, client)}
      seller={sellerFor(invoice, organization)}
      termsDays={termsInDays(invoice.issueDate, invoice.dueDate)}
      ocrReference={ocrReference(invoice.invoiceNumber)}
      reminderFeeOre={REMINDER_FEE_ORE}
      demo={env.DEMO_MODE}
    />
  )

  return { bytes, filename: filenameOf(invoice) }
}

const filenameOf = (invoice: InvoiceRecord) =>
  `${invoice.type === 'CREDIT_NOTE' ? 'kreditfaktura' : 'faktura'}-${invoice.invoiceNumber}.pdf`

const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/**
 * The document as it was when issued.
 *
 * What happens AFTER issue — a payment, interest, a reminder fee, being
 * credited — is not part of the document the customer received; the portal
 * and the ledger show it. So the archived file never carries "BETALD", the
 * fees or "KREDITERAD GENOM", and a document archived on its first download
 * a year late is the same document as one archived the day it went out.
 * Both kinds are 'SENT' the moment they are issued.
 */
function asIssued(invoice: InvoiceRecord): InvoiceRecord {
  return { ...invoice, status: 'SENT', paidAt: null, lateFeeOre: 0, reminderFeeOre: 0, creditNotes: [] }
}

/**
 * A render that failed while archiving — kept apart from every other
 * failure (a broken hash, a lost database), so a download can tell the
 * caller in Swedish what happened. Its `cause` is the renderer's error.
 */
class RenderFailed extends Error {
  constructor(invoiceId: string, cause: unknown) {
    super(`Issued document ${invoiceId} could not be rendered for the archive`, { cause })
    this.name = 'RenderFailed'
  }
}

async function renderAsIssued(invoice: InvoiceRecord): Promise<RenderedPdf> {
  try {
    return await renderInvoicePdf(asIssued(invoice))
  } catch (error) {
    if (error instanceof NotFoundError) throw error
    throw new RenderFailed(invoice.id, error)
  }
}

/**
 * The call that stores a document writes its witness a moment later. A
 * document younger than this without one is that moment, seen by a second
 * download; an older one lost its witness, and that is worth an alert.
 */
const WITNESS_GRACE_MS = 60_000

/**
 * Makes sure the archived document has its witness: one DOCUMENT_ARCHIVED
 * row, in the audit log, with the hash of the bytes stored (ADR 56,
 * round 8). Called only with VERIFIED bytes — a tampered file must never
 * get a witness written for it.
 *
 * Normally the call that stored the document writes it. If that write was
 * lost (the audit write never fails the request, by design), the next
 * download writes it — exactly once, however many downloads race
 * (recordOnce). One indexed read per download when all is well.
 */
async function ensureWitness(invoice: InvoiceRecord, document: StoredDocument, storedNow: boolean): Promise<void> {
  if (!storedNow) {
    try {
      if (await isRecorded(invoice.organizationId, AuditAction.DOCUMENT_ARCHIVED, invoice.id)) return
    } catch (error) {
      // The bytes are verified; a failed look-up of their witness must not
      // turn a good download into a 500. The next download looks again.
      console.error('[pdf] could not look up the DOCUMENT_ARCHIVED witness', {
        invoiceId: invoice.id,
        error: error instanceof Error ? error.message : String(error)
      })
      return
    }
  }

  const written = await recordOnce({
    action: AuditAction.DOCUMENT_ARCHIVED,
    resource: AuditResource.INVOICE,
    userId: null,
    organizationId: invoice.organizationId,
    resourceId: invoice.id,
    details: { sha256: document.sha256, bytes: document.pdf.length }
  })

  if (written && !storedNow && Date.now() - document.createdAt.getTime() > WITNESS_GRACE_MS) {
    // Either the audit write failed when it was stored (logged then), or
    // the row was removed. Recorded now, from bytes that match their hash.
    console.error('[pdf] archived document had no DOCUMENT_ARCHIVED witness; written now', {
      invoiceId: invoice.id,
      storedAt: document.createdAt.toISOString()
    })
    captureException(new Error('Archived document had no DOCUMENT_ARCHIVED witness'), { invoiceId: invoice.id })
  }
}

/** The stored bytes, if they are still the bytes that were stored. */
function verified(invoice: InvoiceRecord, stored: StoredDocument): StoredDocument {
  // The database computed the same hash on insert (a CHECK), and refuses
  // any UPDATE. This is the floor under both: a row changed by hand, with
  // the trigger dropped, is a 500 and an alert — never a quietly different
  // document served as the original.
  if (sha256Hex(stored.pdf) !== stored.sha256) {
    throw new Error(`The archived document of invoice ${invoice.id} does not match its hash`)
  }
  return stored
}

/**
 * The archived document of an issued invoice or credit note: the stored
 * one, or — the first time — rendered as issued, stored, and read back.
 *
 * Safe to race: two first downloads both render, the database keeps the
 * first insert (ON CONFLICT DO NOTHING), and both return what was KEPT.
 * A document, once stored, is never replaced.
 *
 * Every path ends with ensureWitness, AFTER the bytes are verified: the
 * DOCUMENT_ARCHIVED row holds the hash of what was KEPT, in the audit log,
 * outside the archive — a file later swapped together with its own hash
 * still disagrees with it. Exactly one such row per document.
 */
export async function archiveIssuedDocument(invoice: InvoiceRecord): Promise<StoredDocument> {
  if (invoice.status === 'DRAFT') {
    // A draft is not a document yet; archiving one would freeze a preview.
    throw new Error(`Draft ${invoice.id} cannot be archived`)
  }

  const existing = await issuedDocumentRepository.findIssuedDocument(invoice.organizationId, invoice.id)
  if (existing) {
    const document = verified(invoice, existing)
    await ensureWitness(invoice, document, false)
    return document
  }

  const { bytes } = await renderAsIssued(invoice)
  const storedNow = await issuedDocumentRepository.insertIssuedDocumentOnce(invoice.organizationId, invoice.id, {
    sha256: sha256Hex(bytes),
    pdf: new Uint8Array(bytes)
  })

  const stored = await issuedDocumentRepository.findIssuedDocument(invoice.organizationId, invoice.id)
  if (!stored) throw new Error(`The archived document of invoice ${invoice.id} was not stored`)
  const document = verified(invoice, stored)
  await ensureWitness(invoice, document, storedNow)
  return document
}

/** The 422 for a document the renderer cannot draw. */
const unprintable = () =>
  new BusinessRuleError(
    'Fakturan kan inte göras till en PDF och har inte skickats. Mycket många eller mycket långa rader kan behöva delas upp på flera fakturor.'
  )

/**
 * Renders a draft, or throws a 422 if the renderer cannot draw it. The
 * cause is logged and sent to Sentry. A last-resort guard: every invoice
 * the validator accepts — up to 200 lines of 500 characters — renders
 * since round 8 (the crash was react-pdf's second layout pass at 11+
 * pages, not the line table; see pdf/InvoiceDocument.tsx). If something
 * new trips it, valid input is refused with a reason instead of a 500.
 */
async function renderDraftOrRefuse(invoice: InvoiceRecord): Promise<RenderedPdf> {
  try {
    return await renderInvoicePdf(invoice)
  } catch (error) {
    if (error instanceof NotFoundError) throw error
    console.error('[pdf] invoice cannot be rendered', { invoiceId: invoice.id, error })
    captureException(error, { invoiceId: invoice.id })
    throw unprintable()
  }
}

/**
 * Called BEFORE an invoice is sent (round-7 security audit, L5): its
 * document is stored at issue and served for ever, so one the renderer
 * cannot draw must never be issued. Same data as the document it becomes —
 * only the status differs, and the stamps a status adds are short.
 */
export async function assertPrintable(invoice: InvoiceRecord): Promise<void> {
  await renderDraftOrRefuse(invoice)
}

/**
 * At issue: archive the document now. Never throws — by the time this runs
 * the invoice IS issued (committed, numbered, audited), and a failed render
 * or insert must not turn that into an error. The document is then archived
 * on its first download instead, from the same frozen data; logged and sent
 * to Sentry so the gap is seen.
 */
export async function archiveAtIssue(invoice: InvoiceRecord): Promise<void> {
  try {
    await archiveIssuedDocument(invoice)
  } catch (error) {
    console.error('[pdf] archiving at issue failed; it is archived on first download instead', {
      invoiceId: invoice.id,
      error
    })
    captureException(error, { invoiceId: invoice.id })
  }
}

/**
 * What a download serves: the stored bytes of an issued invoice or credit
 * note, a live render of a draft. Admin and customer alike — the caller's
 * right to see the invoice was decided before this is reached.
 */
export async function documentForDownload(invoice: InvoiceRecord): Promise<RenderedPdf> {
  // A preview the renderer cannot draw is the admin's to fix (split the
  // lines), so a 422 that says so — not a 500.
  if (invoice.status === 'DRAFT') return renderDraftOrRefuse(invoice)

  try {
    const stored = await archiveIssuedDocument(invoice)
    return { bytes: Buffer.from(stored.pdf), filename: filenameOf(invoice) }
  } catch (error) {
    // An issued document with no archived copy yet (archiving at issue
    // failed, or it predates the archive) that cannot be rendered now.
    // Nobody can fix it by editing — it is issued — so not a 422; and not
    // a bare 500 either: the customer is told, in Swedish, and we are told
    // through Sentry. Every other failure (a hash that no longer matches,
    // the database) stays the generic 500 the error handler reports.
    if (!(error instanceof RenderFailed)) throw error
    console.error('[pdf] an issued document could not be rendered for its archive', {
      invoiceId: invoice.id,
      error: error.cause
    })
    captureException(error.cause, { invoiceId: invoice.id })
    throw new DocumentUnavailableError({ cause: error })
  }
}
