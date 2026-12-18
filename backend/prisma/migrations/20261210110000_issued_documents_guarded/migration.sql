-- Round 7 security audit (ADR 56): the archive and the issued invoice,
-- guarded in the database as well as in the code.
--
-- 1. IssuedDocument refused only UPDATE. DELETE followed by INSERT of a
--    forged file with its own matching hash — or TRUNCATE — went through,
--    and the forgery would be served as the original. Now both are refused
--    unless the transaction has said, out loud, that it is a wipe
--    (`SET LOCAL fakturly.archive_wipe = 'on'`): the demo's nightly reset
--    and the tests' cleanup do; nothing else in the code does.
--    A guard against accidents and bugs, not against someone holding the
--    database password — they can set the flag too. Against them, the
--    DOCUMENT_ARCHIVED audit row (written by the code at archive time)
--    keeps the hash where the archive cannot change it.
-- 2. Nothing tied an IssuedDocument to an ISSUED invoice: now an insert for
--    a draft is refused.
-- 3. The freeze trigger covered the seller, the buyer and the way back to
--    DRAFT. It now covers everything the document is made of: whose
--    invoice it is (organization, customer), its number, kind, currency,
--    totals, dates and what it credits. The lines are in InvoiceItem, and
--    no code path writes those after issue (not frozen here — noted in
--    ADR 56).
--
-- New functions follow 20261209120000: `SET search_path = ''`, names
-- schema-qualified, EXECUTE revoked from PUBLIC.

-- ── 1. No DELETE, no TRUNCATE, unless it is a declared wipe ─────────

CREATE FUNCTION "issued_document_no_removal"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_setting('fakturly.archive_wipe', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'Issued documents cannot be removed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Row trigger: let the DELETE proceed. Statement trigger (TRUNCATE): the
  -- return value is ignored.
  RETURN OLD;
END
$$;

REVOKE EXECUTE ON FUNCTION "issued_document_no_removal"() FROM PUBLIC;

CREATE TRIGGER "issued_document_no_delete"
  BEFORE DELETE ON "IssuedDocument"
  FOR EACH ROW EXECUTE FUNCTION "issued_document_no_removal"();

CREATE TRIGGER "issued_document_no_truncate"
  BEFORE TRUNCATE ON "IssuedDocument"
  FOR EACH STATEMENT EXECUTE FUNCTION "issued_document_no_removal"();

-- ── 2. Only an issued invoice has a document ────────────────────────

CREATE FUNCTION "issued_document_of_issued_invoice"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  -- Same organization is the composite foreign key's job; this is status.
  IF NOT EXISTS (
    SELECT 1 FROM "public"."Invoice"
    WHERE "id" = NEW."invoiceId" AND "status" <> 'DRAFT'
  ) THEN
    RAISE EXCEPTION 'Invoice % is not issued; a draft has no document', NEW."invoiceId"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

REVOKE EXECUTE ON FUNCTION "issued_document_of_issued_invoice"() FROM PUBLIC;

CREATE TRIGGER "issued_document_of_issued_invoice"
  BEFORE INSERT ON "IssuedDocument"
  FOR EACH ROW EXECUTE FUNCTION "issued_document_of_issued_invoice"();

-- ── 3. An issued invoice is frozen whole ────────────────────────────

-- Same name as before, so the trigger from 20261210090000 runs the new body.
CREATE OR REPLACE FUNCTION "invoice_issued_frozen"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD."status" = 'DRAFT' THEN
    RETURN NEW;
  END IF;

  IF NEW."status" = 'DRAFT' THEN
    RAISE EXCEPTION 'Issued invoice % cannot become a draft again', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."sellerName"      IS DISTINCT FROM OLD."sellerName" OR
     NEW."sellerOrgNumber" IS DISTINCT FROM OLD."sellerOrgNumber" OR
     NEW."sellerVatNumber" IS DISTINCT FROM OLD."sellerVatNumber" OR
     NEW."sellerAddress"   IS DISTINCT FROM OLD."sellerAddress" OR
     NEW."sellerEmail"     IS DISTINCT FROM OLD."sellerEmail" OR
     NEW."sellerBankgiro"  IS DISTINCT FROM OLD."sellerBankgiro" OR
     NEW."sellerFSkatt"    IS DISTINCT FROM OLD."sellerFSkatt" THEN
    RAISE EXCEPTION 'The seller of issued invoice % cannot change', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."buyerName"    IS DISTINCT FROM OLD."buyerName" OR
     NEW."buyerAddress" IS DISTINCT FROM OLD."buyerAddress" OR
     NEW."buyerEmail"   IS DISTINCT FROM OLD."buyerEmail" THEN
    RAISE EXCEPTION 'The buyer of issued invoice % cannot change', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."organizationId"   IS DISTINCT FROM OLD."organizationId" OR
     NEW."clientId"         IS DISTINCT FROM OLD."clientId" OR
     NEW."invoiceNumber"    IS DISTINCT FROM OLD."invoiceNumber" OR
     NEW."type"             IS DISTINCT FROM OLD."type" OR
     NEW."currency"         IS DISTINCT FROM OLD."currency" OR
     NEW."creditsInvoiceId" IS DISTINCT FROM OLD."creditsInvoiceId" OR
     NEW."netTotalOre"      IS DISTINCT FROM OLD."netTotalOre" OR
     NEW."vatTotalOre"      IS DISTINCT FROM OLD."vatTotalOre" OR
     NEW."grossTotalOre"    IS DISTINCT FROM OLD."grossTotalOre" OR
     NEW."issueDate"        IS DISTINCT FROM OLD."issueDate" OR
     NEW."dueDate"          IS DISTINCT FROM OLD."dueDate" THEN
    RAISE EXCEPTION 'Issued invoice % cannot change what it says', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$$;
