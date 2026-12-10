-- Phase 5 (ADR 56): "inbjudan ej accepterad" on the clients page, decided
-- PER CUSTOMER RECORD — has this person signed in since this seller added
-- them? Never from User.passwordSetAt, which is the login's and would show
-- seller B that an address it just added is another seller's active
-- customer.
--
-- Nullable, no default: a record starts "not yet", and login() sets it on
-- every record of that login still without one. A record added later starts
-- empty again, whatever the login has done before.
ALTER TABLE "Client" ADD COLUMN "firstSignInAt" TIMESTAMP(3);

-- Backfill from the audit log: the first successful login by the record's
-- login at or after the record was created. LOGIN_SUCCESS has been written
-- on every login since the audit log existed, under the login's own userId
-- (kept in the demo too, which strips only ip, browser and typed email).
-- Records with no such row stay NULL — not accepted, which is exactly what
-- the log can prove. Served by the AuditLog (userId, createdAt) index.
UPDATE "Client" AS c
SET "firstSignInAt" = (
  SELECT min(a."createdAt")
  FROM "AuditLog" AS a
  WHERE a."userId" = c."userId"
    AND a."action" = 'LOGIN_SUCCESS'
    AND a."createdAt" >= c."createdAt"
);
