-- A credit note must credit an invoice of its OWN organization (ADR 56,
-- phase 3 security checkpoint).
--
-- Every other link between tenant rows is a composite key that includes
-- organizationId — an invoice's client, a ledger row's invoice. The credit
-- note's link to the invoice it cancels was the one left as a plain id. The
-- code never crosses it (createCreditNote sets it only after a scoped update
-- matched), but the database did not enforce it: a future code path that got
-- it wrong would show another seller's invoice number on this seller's credit
-- note, to admins and customers alike. Now that row cannot exist.
--
-- MATCH SIMPLE (Postgres' default): an ordinary invoice has creditsInvoiceId
-- NULL, and a key with a NULL column is not checked, so it is unaffected.
-- Existing rows already satisfy it — the constraint is validated as it is
-- added, and the migration fails rather than accept a row that does not.

-- DropForeignKey
ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_creditsInvoiceId_fkey";

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_creditsInvoiceId_organizationId_fkey" FOREIGN KEY ("creditsInvoiceId", "organizationId") REFERENCES "Invoice"("id", "organizationId") ON DELETE RESTRICT ON UPDATE RESTRICT;
