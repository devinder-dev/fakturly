-- The seller, frozen on every issued invoice (ADR 56, phase 4).
--
-- Until now the PDF printed the seller from env.COMPANY_*, the same for
-- every invoice of every organization, and always the CURRENT value: had the
-- company moved, last year's invoices would have reprinted with the new
-- address. An issued invoice is a legal document and must not change, so
-- each one now carries the seller as it was when it was issued.
--
-- 1. The columns, nullable: a DRAFT has none (it prints the organization's
--    current details, which may still change before it is sent).
-- 2. Backfill every invoice that is not a draft from its organization.
--    That reproduces what those PDFs printed: before multi-tenancy every
--    invoice belonged to the one placeholder organization, which the first
--    tenancy migration created from env.ts's COMPANY_* defaults — the values
--    the PDFs used, since no deployment set COMPANY_* (render.yaml does not).
--    A deployment that DID set its own COMPANY_* must correct its
--    organization row before this runs; docs/deployment.md says so.
-- 3. A CHECK: an issued invoice without a seller cannot exist. markSent and
--    createCreditNote write the status and the snapshot in one statement, so
--    the check holds at every moment; a future path that forgot the snapshot
--    fails loudly instead of printing an invoice with no seller.
--
-- The index serves the composite credit-note key (20261208140000).

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "sellerAddress" TEXT,
ADD COLUMN     "sellerBankgiro" TEXT,
ADD COLUMN     "sellerEmail" TEXT,
ADD COLUMN     "sellerFSkatt" BOOLEAN,
ADD COLUMN     "sellerName" TEXT,
ADD COLUMN     "sellerOrgNumber" TEXT,
ADD COLUMN     "sellerVatNumber" TEXT;

-- Backfill: every issued invoice, from its own organization.
UPDATE "Invoice" AS i
SET "sellerName"      = o."name",
    "sellerOrgNumber" = o."orgNumber",
    "sellerVatNumber" = o."vatNumber",
    "sellerAddress"   = o."address",
    "sellerEmail"     = o."email",
    "sellerBankgiro"  = o."bankgiro",
    "sellerFSkatt"    = o."fSkatt"
FROM "Organization" AS o
WHERE o."id" = i."organizationId"
  AND i."status" <> 'DRAFT';

-- Issued means a seller. (vatNumber and bankgiro may be NULL: not every
-- seller has them.)
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_seller_snapshot_when_issued" CHECK (
  "status" = 'DRAFT'
  OR (
    "sellerName" IS NOT NULL
    AND "sellerOrgNumber" IS NOT NULL
    AND "sellerAddress" IS NOT NULL
    AND "sellerEmail" IS NOT NULL
    AND "sellerFSkatt" IS NOT NULL
  )
);

-- CreateIndex
CREATE INDEX "Invoice_creditsInvoiceId_organizationId_idx" ON "Invoice"("creditsInvoiceId", "organizationId");
