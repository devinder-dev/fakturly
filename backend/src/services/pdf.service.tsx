// pdf.service.ts — renders an invoice to PDF bytes.
//
// Sits in the service layer because it decides WHAT goes on the document:
// which client, which seller details (frozen on an issued invoice, current
// on a draft), which reference number and terms. The layout
// itself is in pdf/InvoiceDocument.tsx and knows nothing about the database.
//
// Nothing is stored. The PDF is produced on every request from the invoice
// row, which is the record. A stored file would be a second copy that could
// disagree with the first — and a sent invoice is frozen, so regenerating
// it always yields the same document.

import { renderToBuffer } from '@react-pdf/renderer'
import { InvoiceDocument, type SellerDetails } from '../pdf/InvoiceDocument.tsx'
import { ocrReference } from '../lib/ocr.ts'
import { REMINDER_FEE_ORE } from '../lib/money.ts'
import * as clientRepository from '../repositories/client.repository.ts'
import * as organizationRepository from '../repositories/organization.repository.ts'
import type { OrganizationRecord } from '../repositories/organization.repository.ts'
import { NotFoundError } from '../lib/errors.ts'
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
 * Renders an invoice the caller has ALREADY been allowed to see.
 *
 * Takes the loaded record rather than an id on purpose. Ownership is decided
 * by invoice.service.getInvoiceForCaller, and this function cannot be reached
 * without going through it — so there is no second copy of the "may this
 * client see this invoice" rule here to drift out of sync.
 */
export async function renderInvoicePdf(invoice: InvoiceRecord): Promise<RenderedPdf> {
  // The invoice was loaded through an ownership check already; its client is
  // looked up within the same organization, never by id alone.
  const client = await clientRepository.findClientById(invoice.organizationId, invoice.clientId)
  if (!client) {
    throw new NotFoundError('Kunden')
  }
  // The invoice's OWN organization — never the caller's. A customer of two
  // sellers downloading seller B's invoice must get B on it.
  const organization = await organizationRepository.findOrganizationById(invoice.organizationId)
  if (!organization) {
    throw new NotFoundError('Organisationen')
  }

  const bytes = await renderToBuffer(
    <InvoiceDocument
      invoice={invoice}
      client={client}
      seller={sellerFor(invoice, organization)}
      termsDays={termsInDays(invoice.issueDate, invoice.dueDate)}
      ocrReference={ocrReference(invoice.invoiceNumber)}
      reminderFeeOre={REMINDER_FEE_ORE}
    />
  )

  return {
    bytes,
    filename: `${invoice.type === 'CREDIT_NOTE' ? 'kreditfaktura' : 'faktura'}-${invoice.invoiceNumber}.pdf`
  }
}
