-- Round 8 (ADR 56): the lines of an issued invoice are frozen in the
-- database, as the invoice row itself already is (invoice_issued_frozen).
--
-- A line says what the customer was invoiced for: description, quantity,
-- price, VAT. No code path writes InvoiceItem after issue; this makes that
-- a guarantee instead of a habit — a future path that forgot fails loudly.
--
-- Refused unless the invoice is a DRAFT:
--   UPDATE  of a line (including moving it to or from another invoice);
--   DELETE  of a line.
-- Refused always: TRUNCATE (row triggers do not see it).
-- All three are allowed inside a declared wipe — the SAME transaction-local
-- flag as the archive (`SET LOCAL fakturly.archive_wipe = 'on'`, see
-- 20261210110000): the demo's nightly reset and the tests' cleanup. A guard
-- against accidents and bugs; someone holding the database password can
-- set the flag too.
--
-- INSERT stays allowed, on purpose: createCreditNote creates the credit
-- note — issued from its first moment — together with its lines, in the
-- issuing transaction. A rule "no line for an issued invoice" would refuse
-- that. What an issued invoice charges is still frozen: its totals are in
-- invoice_issued_frozen, and its document is the archived bytes.
--
-- A line whose invoice no longer exists is let through: that is the
-- cascade when a DRAFT is deleted (the parent row is already gone when the
-- cascade reaches its lines). An issued invoice cannot get that far — its
-- ledger rows and its archived document hold it with ON DELETE RESTRICT,
-- and deleteDraftInvoice deletes only WHERE status = 'DRAFT'.
--
-- Same conventions as 20261210110000: `SET search_path = ''`, names
-- schema-qualified, EXECUTE revoked from PUBLIC.

CREATE FUNCTION "invoice_item_frozen"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_setting('fakturly.archive_wipe', true) = 'on' THEN
    IF TG_OP = 'UPDATE' THEN
      RETURN NEW;
    END IF;
    -- DELETE: let it proceed. TRUNCATE (statement level): ignored.
    RETURN OLD;
  END IF;

  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'Invoice lines cannot be truncated'
      USING ERRCODE = 'check_violation';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "public"."Invoice"
    WHERE "id" = OLD."invoiceId" AND "status" <> 'DRAFT'
  ) THEN
    RAISE EXCEPTION 'The lines of issued invoice % cannot change', OLD."invoiceId"
      USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  -- A draft's line moved onto an issued invoice would add to what it says.
  IF NEW."invoiceId" IS DISTINCT FROM OLD."invoiceId" AND EXISTS (
    SELECT 1 FROM "public"."Invoice"
    WHERE "id" = NEW."invoiceId" AND "status" <> 'DRAFT'
  ) THEN
    RAISE EXCEPTION 'The lines of issued invoice % cannot change', NEW."invoiceId"
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$$;

REVOKE EXECUTE ON FUNCTION "invoice_item_frozen"() FROM PUBLIC;

CREATE TRIGGER "invoice_item_frozen"
  BEFORE UPDATE OR DELETE ON "InvoiceItem"
  FOR EACH ROW EXECUTE FUNCTION "invoice_item_frozen"();

CREATE TRIGGER "invoice_item_no_truncate"
  BEFORE TRUNCATE ON "InvoiceItem"
  FOR EACH STATEMENT EXECUTE FUNCTION "invoice_item_frozen"();
