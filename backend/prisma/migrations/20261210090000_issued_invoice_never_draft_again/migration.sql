-- Round 7 (ADR 56): an issued invoice can never become a draft again.
--
-- 20261209120000's trigger froze the seller of an issued invoice. It did
-- not stop the way around it: UPDATE status back to 'DRAFT' (now the seller
-- may change, as on any draft), then issue it again with another seller.
-- No code path does that — every write to status is a field-whitelisted
-- updateMany guarded by the status it expects — but "never" should not
-- depend on every future path remembering. This replaces the trigger with
-- one that refuses both.
--
-- Replaced rather than edited: 20261209120000 is applied, and an applied
-- migration is never changed.

DROP TRIGGER "invoice_seller_frozen" ON "Invoice";
DROP FUNCTION "invoice_seller_frozen"();

CREATE FUNCTION "invoice_issued_frozen"() RETURNS trigger
LANGUAGE plpgsql
-- Touches only OLD and NEW, but pinned anyway: a function that resolves
-- names through the caller's search_path can be hijacked by a schema the
-- caller controls (Supabase's linter flags every function without this).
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

  RETURN NEW;
END
$$;

-- Nobody calls it directly; the trigger fires it whoever updates the row.
REVOKE EXECUTE ON FUNCTION "invoice_issued_frozen"() FROM PUBLIC;

CREATE TRIGGER "invoice_issued_frozen"
  BEFORE UPDATE ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION "invoice_issued_frozen"();
