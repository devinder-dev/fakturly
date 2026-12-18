-- Round 7 (ADR 56, owner's decision): an issued invoice never changes.
--
-- 1. The BUYER is frozen on an issued invoice, like the seller since
--    20261209090000: three columns, a backfill of every issued invoice from
--    its Client, a CHECK, and the freeze trigger extended to them.
-- 2. IssuedDocument: the exact PDF of every issued invoice and credit note,
--    stored once and served on every download. Append-only.

-- ── 1. The buyer ─────────────────────────────────────────────

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "buyerAddress" TEXT,
ADD COLUMN     "buyerEmail" TEXT,
ADD COLUMN     "buyerName" TEXT;

-- Backfill: every issued invoice, from its customer as the customer is
-- now — the best record there is of what the invoice was sent to. Joined
-- on the composite key, so a row can only ever take its own
-- organization's customer. Runs while the freeze trigger still ignores
-- the buyer columns (it is extended below).
UPDATE "Invoice" AS i
SET "buyerName"    = c."name",
    "buyerAddress" = c."address",
    "buyerEmail"   = c."email"
FROM "Client" AS c
WHERE c."id" = i."clientId"
  AND c."organizationId" = i."organizationId"
  AND i."status" <> 'DRAFT';

-- An issued invoice without a buyer is impossible from here on. The
-- address may be NULL: a customer need not have one on file.
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_buyer_snapshot_when_issued"
  CHECK ("status" = 'DRAFT' OR ("buyerName" IS NOT NULL AND "buyerEmail" IS NOT NULL));

-- The freeze now covers the buyer too. Same function name, so the trigger
-- created in 20261210090000 picks the new body up as it is.
CREATE OR REPLACE FUNCTION "invoice_issued_frozen"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD."status" <> 'DRAFT' AND NEW."status" = 'DRAFT' THEN
    RAISE EXCEPTION 'Issued invoice % cannot become a draft again', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD."status" <> 'DRAFT' AND (
    NEW."sellerName"      IS DISTINCT FROM OLD."sellerName" OR
    NEW."sellerOrgNumber" IS DISTINCT FROM OLD."sellerOrgNumber" OR
    NEW."sellerVatNumber" IS DISTINCT FROM OLD."sellerVatNumber" OR
    NEW."sellerAddress"   IS DISTINCT FROM OLD."sellerAddress" OR
    NEW."sellerEmail"     IS DISTINCT FROM OLD."sellerEmail" OR
    NEW."sellerBankgiro"  IS DISTINCT FROM OLD."sellerBankgiro" OR
    NEW."sellerFSkatt"    IS DISTINCT FROM OLD."sellerFSkatt"
  ) THEN
    RAISE EXCEPTION 'The seller of issued invoice % cannot change', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD."status" <> 'DRAFT' AND (
    NEW."buyerName"    IS DISTINCT FROM OLD."buyerName" OR
    NEW."buyerAddress" IS DISTINCT FROM OLD."buyerAddress" OR
    NEW."buyerEmail"   IS DISTINCT FROM OLD."buyerEmail"
  ) THEN
    RAISE EXCEPTION 'The buyer of issued invoice % cannot change', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$$;

-- ── 2. The archive ───────────────────────────────────────────

-- CreateTable
CREATE TABLE "IssuedDocument" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "pdf" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IssuedDocument_pkey" PRIMARY KEY ("id"),
    -- The stored hash IS the hash of the stored bytes: the database computes
    -- it again on insert, so a row whose two disagree cannot exist.
    CONSTRAINT "IssuedDocument_sha256_of_pdf" CHECK ("sha256" = encode(sha256("pdf"), 'hex'))
);

-- CreateIndex
CREATE INDEX "IssuedDocument_organizationId_createdAt_idx" ON "IssuedDocument"("organizationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "IssuedDocument_invoiceId_organizationId_key" ON "IssuedDocument"("invoiceId", "organizationId");

-- AddForeignKey
ALTER TABLE "IssuedDocument" ADD CONSTRAINT "IssuedDocument_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey: the document's invoice, in the SAME organization.
ALTER TABLE "IssuedDocument" ADD CONSTRAINT "IssuedDocument_invoiceId_organizationId_fkey" FOREIGN KEY ("invoiceId", "organizationId") REFERENCES "Invoice"("id", "organizationId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ADR 54: every table has RLS on; Supabase's Data API sees nothing.
ALTER TABLE "IssuedDocument" ENABLE ROW LEVEL SECURITY;

-- Append-only in the database too: no UPDATE, ever. (DELETE stays possible
-- for the demo's nightly wipe and the tests' cleanup; the code has none —
-- a test greps src/ for it — and Invoice's foreign key refuses to drop an
-- invoice that has a document.)
CREATE FUNCTION "issued_document_append_only"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Issued document % cannot change', OLD."id"
    USING ERRCODE = 'check_violation';
END
$$;

REVOKE EXECUTE ON FUNCTION "issued_document_append_only"() FROM PUBLIC;

CREATE TRIGGER "issued_document_append_only"
  BEFORE UPDATE ON "IssuedDocument"
  FOR EACH ROW EXECUTE FUNCTION "issued_document_append_only"();
