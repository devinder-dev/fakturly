// issuedDocument.repository.ts — the archive of issued PDFs (ADR 56, round 7).
//
// Two functions, a read and an insert, and that is all there will ever be:
// IssuedDocument is append-only. No update, no delete — a test greps src/
// to keep it so, and the database refuses UPDATE, DELETE and TRUNCATE with
// triggers (a delete only inside a declared wipe: the demo's nightly reset).
// Both are scoped by organization, like every tenant table's queries.

import { prisma } from '../lib/prisma.ts'

export type StoredDocument = {
  sha256: string
  pdf: Uint8Array<ArrayBuffer>
}

/** The stored PDF of one of THIS organization's documents, or null. */
export async function findIssuedDocument(
  organizationId: string,
  invoiceId: string
): Promise<StoredDocument | null> {
  return prisma.issuedDocument.findFirst({
    where: { organizationId, invoiceId },
    select: { sha256: true, pdf: true }
  })
}

/**
 * Stores a document unless one is already stored for the invoice. True when
 * THIS call stored it, false when one was there already.
 *
 * `skipDuplicates` is Postgres's ON CONFLICT DO NOTHING on the unique
 * (invoiceId, organizationId): two first downloads at once both render,
 * one insert wins, and both callers then read back the SAME row — the
 * first one stored is the document, for ever. The composite foreign key
 * makes an organizationId that is not the invoice's own a violation, so
 * the row cannot land in another tenant's archive.
 */
export async function insertIssuedDocumentOnce(
  organizationId: string,
  invoiceId: string,
  document: StoredDocument
): Promise<boolean> {
  const { count } = await prisma.issuedDocument.createMany({
    data: [{ organizationId, invoiceId, sha256: document.sha256, pdf: document.pdf }],
    skipDuplicates: true
  })
  return count === 1
}
