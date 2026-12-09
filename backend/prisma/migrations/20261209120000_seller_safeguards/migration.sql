-- Safeguards from phase 4's security audit (ADR 56).
--
-- 1. AuditLog.details: ORGANIZATION_UPDATED now records WHICH fields
--    changed, from → to. A bankgiro switched to an attacker's account and
--    back again left two identical "something changed" rows before.
-- 2. EmailType ORGANIZATION_CHANGED: the notice sent to the previous address
--    and every admin when the name, email or bankgiro changes.
-- 3. A trigger that freezes the seller on an issued invoice. The CHECK in
--    20261209090000 only demands that the seller is THERE; nothing stopped a
--    later UPDATE from rewriting it. Every write today is a field-whitelisted
--    updateMany that never touches seller*, so this changes no behaviour —
--    it makes "an issued invoice's seller never changes" a property of the
--    database instead of a habit of the code.

-- AlterEnum
ALTER TYPE "EmailType" ADD VALUE 'ORGANIZATION_CHANGED';

-- AlterTable
ALTER TABLE "AuditLog" ADD COLUMN     "details" JSONB;

-- markSent's UPDATE (DRAFT → SENT with the seller) passes: OLD is a draft.
-- Any later change to the seller of a non-draft invoice is refused.
CREATE FUNCTION "invoice_seller_frozen"() RETURNS trigger
LANGUAGE plpgsql
-- Touches only OLD and NEW, but pinned anyway: a function that resolves
-- names through the caller's search_path can be hijacked by a schema the
-- caller controls (Supabase's linter flags every function without this).
SET search_path = ''
AS $$
BEGIN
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
REVOKE EXECUTE ON FUNCTION "invoice_seller_frozen"() FROM PUBLIC;

CREATE TRIGGER "invoice_seller_frozen"
  BEFORE UPDATE ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION "invoice_seller_frozen"();
