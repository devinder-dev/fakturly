# Fakturly — Architecture Decision Record

Why the system is built the way it is. Each entry records the decision, the
reasoning, and what was rejected — because in six months the rejected option
will look tempting again and the reason it lost will have been forgotten.

Format: **Context → Decision → Why → Rejected alternative**

---

## 1. Money is stored as integers in öre

**Context:** Invoices, line items, late fees and payments all carry amounts.

**Decision:** Every money value is an `Int` counting öre (1 SEK = 100 öre),
named so the unit is unmistakable: `amountOre`, `unitPriceOre`, `lateFeeOre`.

**Why:** Floating-point numbers cannot represent most decimal fractions
exactly. `0.1 + 0.2 === 0.30000000000000004`. Over thousands of invoices those
errors accumulate into real money that does not reconcile. Integers are exact.

**Rejected:** `Float`/`Decimal` columns. Postgres `NUMERIC` would be exact, but
JavaScript has no native decimal type, so values would still pass through
`Number` somewhere in the stack and lose precision. Integers avoid the problem
in every layer at once.

**Consequence:** conversion happens only at the display edge —
`(ore / 100).toFixed(2) + ' SEK'`. Never in business logic.

---

## 2. Financial history is append-only

**Context:** Invoices change status, gain late fees, and get paid.

**Decision:** `Transaction` and `AuditLog` rows are never updated or deleted.
Invoices are never deleted either — only their `status` changes. A correction
is a **new** row with a negative amount and type `ADJUSTMENT`.

**Why:** An auditor must be able to reconstruct what the system believed at any
point in time. If a row can be edited, history is not evidence. This is also a
legal requirement for accounting records in Sweden.

**Rejected:** Updating rows in place with an `updatedAt` timestamp. Simpler,
but it destroys the audit trail — you can see that something changed, never
what it was before.

---

## 3. Money operations are atomic

**Decision:** Any change to an invoice's balance and its corresponding
`Transaction` row happen inside one `prisma.$transaction`.

**Why:** A payment recorded without its transaction row is corrupt data — the
invoice says paid, the ledger disagrees, and nothing reconciles. Both rows
land or neither does.

---

## 4. Layered architecture: route → controller → service → repository

**Decision:** Each layer may only call the one below it. Services take plain
arguments and return plain data — they never receive `request` or `reply`.

**Why:** The overdue-invoice job runs from a BullMQ worker and a cron trigger,
where no HTTP request exists. A service coupled to `request` simply cannot be
called from there. Keeping services HTTP-agnostic is what makes the same
business logic reusable from an API route, a background job, and a test.

**Rejected:** Logic in route handlers. Faster to write, impossible to reuse,
and untestable without spinning up an HTTP server.

---

## 5. Bun + Fastify + Prisma 7 on PostgreSQL

**Decision:** Bun as runtime, Fastify 5 as framework, Prisma 7 as ORM.

**Why:** Relational data (clients → invoices → line items → transactions) fits
Postgres naturally. Prisma gives type-safe queries and versioned migrations.
Fastify is fast, has real plugin encapsulation, and was already familiar.

**Note on Prisma 7:** the Rust query engine is gone. The application now
supplies the database driver (`pg`) wrapped in a *driver adapter*. This is why
`pg` and `@prisma/adapter-pg` are dependencies, and why the connection URL
lives in `prisma.config.ts` rather than `schema.prisma`.

---

## 6. Shared resources registered through `fastify-plugin`

**Decision:** `app.prisma` and `app.redis` are decorated inside plugins wrapped
in `fp()`.

**Why:** Fastify encapsulates plugins by default — anything a plugin registers
is invisible to its parent. Without `fp()`, `app.decorate('prisma', ...)` is
scoped to that plugin only and routes fail with "prisma is not defined". `fp()`
explicitly breaks encapsulation so the decoration applies app-wide.

**Also:** one `PrismaClient` per process, never per request. A client owns a
connection pool; one per request would exhaust Postgres's connection limit.

---

## 7. Environment variables validated at boot (fail fast)

**Decision:** `lib/env.ts` validates all env vars with Zod at startup and calls
`process.exit(1)` on failure. Nothing reads `process.env` directly afterwards.

**Why:** Without it, a missing `JWT_SECRET` lets the app boot happily and
crash later — possibly in production, mid-payment. A crash at startup is a good
crash: it happens in front of whoever just deployed.

---

## 8. Liveness and readiness are separate endpoints

**Decision:** `/health` reports the process is alive. `/health/ready` verifies
Postgres and Redis actually respond, returning 503 if not.

**Why:** They answer different questions. A load balancer should stop sending
traffic to an instance whose database is down (`ready` fails) without killing
and restarting it (`live` still passes).

---

## 9. Graceful shutdown on SIGINT/SIGTERM

**Decision:** `app.close()` drains in-flight requests and runs `onClose` hooks
before the process exits.

**Why:** In a payment system a request killed mid-transaction can leave
inconsistent state. `docker stop` and every hosting platform send SIGTERM
first — honouring it is the difference between a clean stop and corruption.

---

## 10. Argon2id for passwords — not bcrypt

*Decided 2026-08-03, superseding an earlier bcrypt cost-12 plan.*

**Decision:** `@node-rs/argon2` with OWASP 2024 parameters —
`memoryCost: 19456` (19 MiB), `timeCost: 2`, `parallelism: 1`.

**Why:** Argon2id is **memory-hard**. Cracking rigs get their advantage from
massive parallelism, and GPUs/ASICs have limited fast memory per core — forcing
19 MiB per hash attempt removes most of that advantage. bcrypt is CPU-hard but
memory-cheap, so it parallelises far better for an attacker.

Argon2id also has no length trap. **bcrypt silently truncates at 72 bytes** — a
100-character passphrase quietly loses its last 28 characters, with no error.

**Rejected:** bcrypt cost 12 (still OWASP-acceptable, widely deployed, but
strictly weaker here); `Bun.password` (built in, but would tie auth code to the
Bun runtime); the `argon2` npm package (needs a node-gyp compile step, whereas
`@node-rs/argon2` ships prebuilt binaries).

---

## 11. Password policy follows NIST SP 800-63B

**Decision:** Minimum 12 characters. Maximum 128 (a DoS guard, not policy).
**No** composition rules. **No** forced rotation. Unicode normalized to NFKC.
Checked against known-breached passwords.

**Why:** This is the opposite of conventional wisdom, and the conventional
wisdom is wrong. "Must contain uppercase, number and symbol" reliably produces
`Password1!` — it *reduces* real entropy by pushing everyone into the same
predictable patterns. Forced rotation produces `Summer2026` → `Summer2027`.
Length and breach-checking catch far more real attacks than complexity ever did.

NFKC normalization matters because the same passphrase typed on different
devices can produce different byte sequences — and would then hash differently,
locking the user out of their own account.

---

## 12. Breach checking via HaveIBeenPwned k-anonymity

**Decision:** On password set/change, send the **first 5 characters** of the
password's SHA-1 hash to the HIBP range API, receive ~800 candidate suffixes,
and match locally.

**Why:** It checks against roughly a billion real breached passwords without
the password — or even its full hash — ever leaving our server. HIBP never
receives enough information to identify which password was checked.

**Failure mode:** if the API is unreachable we fail *open* (allow the password).
Rejecting logins because a third-party service is down would be worse.

---

## 13. No public registration — admin provisions users

*Decided 2026-08-03.*

**Decision:** There is no `POST /auth/register`. An admin creates the `User`
and `Client` rows together in one transaction. The first ADMIN comes from a
seed script.

**Why:** Two reasons. Structurally, `Client.userId` is required and unique — a
self-registered user would have no `Client` record and a broken portal.
Practically, this is how every real invoicing and banking system works: you do
not sign yourself up as a customer of an accounts-receivable ledger. It also
removes an entire class of abuse (fake signups, enumeration on register).

**Rejected:** Public registration with a forced `CLIENT` role. Easier to test,
but leaves the missing-`Client`-record problem unsolved.

> **Amended by ADR 56 (2026-12-17):** still no public registration, but the
> first admin of each organization is created by the operator
> (`bun run org:create`), not by a seed. A customer's login is no longer one
> per `Client`: an address that already has a login gets a new customer
> record with the next seller and keeps its one password (phase 5). The demo
> seeds two companies, each with its own admin, and one customer of both.

---

## 14. Access + refresh tokens with rotation and theft detection

**Decision:** 15-minute access token (JWT). 30-day refresh token — 256 random
bits, stored as SHA-256 in the `RefreshToken` table, rotated on every use.
All tokens from one login share a `familyId`. Using an already-rotated token
means it was stolen: the entire family is revoked and re-login is forced.

**Why:** A stolen access token is useless within 15 minutes. Rotation means a
stolen *refresh* token is only usable until the legitimate user next refreshes —
at which point the reuse is detected and everything is revoked. Without
rotation, a stolen refresh token grants 30 days of silent access.

**Rejected:** A single long-lived token. Simpler, but a leak means hours of
unrestricted access with no way to detect it.

---

## 15. SHA-256 for refresh tokens, Argon2id for passwords

**Decision:** Different hash algorithms for the two token types — deliberately.

**Why:** *Match the hash to the entropy of the input.* A refresh token is 256
bits from a CSPRNG: there is nothing to guess, so a slow hash adds no security
and makes every refresh expensive. A password is human-chosen and low-entropy:
slowness is the entire defence. Using Argon2id for refresh tokens would be
cargo-cult security; using SHA-256 for passwords would be negligence.

---

## 16. JWT with a Redis `jti` denylist

**Decision:** Each access token carries a unique `jti`. Logout writes that
`jti` to Redis with `TTL = exp - now`. `authenticate` checks the denylist.

**Why:** Pure stateless JWTs cannot be revoked — logout is a lie, the token
stays valid until expiry. The self-expiring TTL is the elegant part: the entry
evicts itself exactly when the token would have expired anyway, so the denylist
never grows unbounded and needs no cleanup job.

**Also:** never put PII in a JWT. It is base64-encoded, not encrypted — anyone
holding the token can read every claim.

---

## 17. `AuditLog.userId` is nullable

*Changed 2026-08-03; it was required in the original schema.*

**Decision:** `userId` is optional, and an `email` column records what was
attempted when no user matched.

**Why:** A failed login for an email that does not exist has no user to
reference. Those are precisely the events that reveal credential stuffing —
someone testing leaked passwords against thousands of addresses. The original
required foreign key made the single most security-relevant event in the system
impossible to record.

---

## 18. Audit logs are written in a separate transaction

**Decision:** The `AuditLog` write never shares a transaction with the business
operation it records, and a failed audit write never fails the user's operation.

**Why:** If they shared a transaction, a rollback would erase the evidence that
anything was attempted. For a failed login that is exactly backwards — the
rollback would delete the record you most need.

---

## 19. Rate limiting is Redis-backed, per IP *and* per account

**Decision:** Counters live in Redis, not process memory. Two layers: per IP,
and per account.

**Why:** In-memory limits reset on every deploy and are per-instance — three
instances means three times the allowed attempts. Per-IP alone misses slow
distributed attacks that rotate addresses; per-account alone misses an attacker
spraying one password across many accounts.

---

## 20. Account lockout — with a known trade-off

**Decision:** Progressive delays first (100ms, 400ms, 1.6s …), then lockout
after 5 failures as a backstop.

**Why the caveat matters:** pure hard lockout is a **self-inflicted denial of
service** — anyone can lock you out of your own account by deliberately failing
five times. Real banks pair lockout with progressive delays and unlock-by-email
rather than relying on lockout alone.

---

## 21. Auth failures return one generic error, in constant time

**Decision:** Every auth failure returns the same message, status and timing:
"Invalid email or password". When no user is found, a **dummy hash verify still
runs**.

**Why:** Distinguishing "no such user" from "wrong password" lets an attacker
enumerate your entire customer list. Timing does the same thing more subtly: if
an unknown email returns in 5 ms and a real one takes 300 ms (the Argon2id
cost), the response time itself is the answer. Running the dummy verify keeps
both paths equally slow.

---

## 22. VAT lives on the line item, not the invoice

**Context:** The original schema had no VAT anywhere, which meant it could not
produce a legally valid Swedish invoice.

**Decision:** Each `InvoiceItem` carries its own `vatRate`, plus stored
`netOre`, `vatOre` and `grossOre`. The invoice stores `netTotalOre`,
`vatTotalOre` and `grossTotalOre`.

**Why per line:** one invoice legitimately mixes rates — consulting at 25% and
a printed book at 6% on the same document. A single rate per invoice would
have needed a second migration the first time that happened.

**Why rates are basis points** (`2500` = 25.00%): the same reason money is öre.
`0.25` has no exact binary representation, and a VAT rate multiplied by an
amount is exactly where that error would land.

**Why the amounts are stored, not computed on read:** an invoice is a financial
record. What it said when it was issued must not change because a calculation
was later corrected.

---

## 23. VAT is rounded per line, then summed

**Decision:** Round each line's VAT to whole öre, then add those up. Not: sum
the net and apply VAT once.

**Why:** the two genuinely differ. Three lines of 33 öre at 25% give **24 öre**
per-line and **25 öre** total-first. Per-line is what the printed invoice
shows — each row displays its own VAT, and those displayed figures must add up
to the stated total, or the document visibly does not sum.

Skatteverket permits either method. It does not permit switching between them.

---

## 24. Rounding is half away from zero

**Decision:** `roundOre` rounds `0.5` up and `-0.5` down. Not `Math.round`.

**Why:** `Math.round(-0.5)` is `0` — it rounds half toward positive infinity.
That asymmetry means a credit note would fail to cancel its original invoice by
one öre. The result is a ledger that will not balance, discovered months later,
with no obvious cause.

Tested directly: `roundOre(-x) === -roundOre(x)`, and a credit note cancels its
original to exactly zero.

---

## 25. Invoice numbers are allocated server-side from a per-year counter

**Context:** Bokföringslagen requires invoice numbers to form an unbroken
series. The point is that a deleted invoice cannot be hidden: if `2026-0007` is
missing, that absence is visible and must be explained.

**Decision:** A single `INSERT … ON CONFLICT DO UPDATE … RETURNING` against an
`InvoiceNumberSeries` row. The caller never supplies a number.

**Rejected — read then write:** between reading 7 and writing 8, another request
reads 7 too. Both write 8. Two invoices, one number. It only appears under
load, which for an invoicing system means month end.

**Rejected — `SELECT … FOR UPDATE` inside the invoice transaction:** it would
hold the lock until the whole invoice commits, serialising every invoice
creation in the system behind one row.

**Accepted cost:** because allocation runs in its own transaction, a later
failure leaves a number unused. A gap is explainable; a duplicate is not.

Verified with 50 parallel allocations producing an unbroken 1–50.

> **Amended by ADR 56 (2026-12-17):** the counter is per organization and
> year (`InvoiceNumberSeries` keyed by `(organizationId, year)`), because the
> unbroken series Bokföringslagen asks for is the seller's, not the
> platform's. Every company starts at 0001, so two sellers' invoices can
> share a number: anything that shows invoices from several sellers to one
> person (the customer portal) names the seller on each row.

---

## 26. The ledger entry is written on send, not on creation

*Discovered by a failing test, 2026-08-14.*

**Context:** Deleting a DRAFT invoice failed on a foreign key — the
`INVOICE_CREATED` transaction row pointed at it.

**Rejected fix:** `onDelete: Cascade` on `Transaction`. It would have made the
test pass and made ledger rows deletable, quietly destroying the append-only
guarantee in decision 2.

**Decision:** A DRAFT writes no ledger row. `markSent` updates the status and
writes the entry in one transaction.

**Why:** a draft is not a financial event. Nobody has been invoiced, nothing is
owed, and it can still be deleted. The ledger records the moment the invoice
*becomes* a financial document — which is when it is sent, and from which point
it can never be edited or deleted.

Both facts must land together: an invoice marked SENT without its ledger row
means money is owed and the ledger does not know.

---

## 27. A sent invoice is frozen; only drafts can be deleted

**Decision:** `DRAFT → SENT → PAID | OVERDUE`, encoded as a lookup table rather
than a chain of conditionals. DRAFT is the only deletable state.

**Why a table:** the rules can be read at a glance, and adding a status cannot
silently create a path nobody considered.

**Why frozen:** once sent, a copy exists outside our system and Swedish
bookkeeping law treats it as a financial record. A correction is a credit note,
never an edit. A deleted sent invoice would leave a hole in the numbered series
that somebody has to account for.

**Concurrency:** the expected status sits in the `WHERE` clause rather than
being checked beforehand, so two admins clicking "send" simultaneously cannot
both succeed. Verified that a refused second send writes no second ledger row.

---

## 28. Ownership checks answer 404, never 403

**Decision:** A client requesting a row belonging to someone else gets the same
response as one requesting a row that never existed.

**Why:** 403 means "this exists, and it is not yours". Walk a range of ids and
every 403 is a real record — the customer base, enumerated, without ever seeing
a single row.

**It matters more for invoices than for clients:** numbers are sequential by
law, so confirming that `2026-0007` exists reveals how many invoices the
business has issued this year. That is commercially sensitive on its own.

**Related:** list endpoints scope the QUERY, not the results. Filtering after
fetching means another client's rows were already read into memory, and one
forgotten filter later they are in a response.

**Cost:** worse debugging. A developer hitting the wrong id sees "not found"
rather than "wrong account". The same trade as the identical login errors in
decision 21.

---

## 29. Late fees follow räntelagen, not a flat percentage

*Changed 2026-08-14. The original plan was 10% of the invoice.*

**Decision:** Dröjsmålsränta at referensränta + 8 percentage points, annual,
accruing per day from the due date. Räntelagen (1975:635) § 6.

**Why the flat percentage was wrong:** it does not grow with the delay. The
same 1 250 kr whether the customer is one day late or two years. That is a
**penalty**, not interest — and a penalty clause never contractually agreed is
generally unenforceable. It also under-charges the debtor who is a year late
and over-charges the one who is a day late.

30 days late is 102,74 kr on a 12 500 kr invoice. 400 days is 1 369,86 kr.

**The reference rate lives in `money.ts` with the date it was last checked**,
because the Riksbank changes it twice a year. A hardcoded rate with no
provenance is worse than one you can verify.

---

## 30. Interest accrues; each accrual is its own ledger row

**Decision:** The daily job charges only the **increment** since the last run,
and writes a `LATE_FEE_ADDED` row for it.

**Why not the total each run:** the job runs daily. Charging the full accrued
interest every time would compound it into nonsense within a week.

**Why one row per accrual:** the rows sum exactly to the fee shown on the
invoice, so the figure is explainable line by line. A customer who sees a
number that changed without explanation disputes it; one who can read where it
came from usually pays it. Verified by asserting the sum.

---

## 31. `runOverdueCheck` takes the clock as an argument

**Decision:** `runOverdueCheck(now: Date)` rather than reading `new Date()`
internally.

**Why:** it is the difference between "what happens 400 days late" being a
one-line test and being a test nobody can write. A job whose behaviour depends
on a hidden clock can only be tested by waiting or by mocking time globally,
and neither produces a test anyone trusts.

---

## 32. cron enqueues; BullMQ executes

**Decision:** node-cron only adds a job to a queue. BullMQ owns execution,
with retries, backoff and a record of every attempt.

**Why not cron alone:** a job that throws is simply gone. No retry, no record,
no way to know. "Late fees silently stopped being applied" is a revenue
problem nobody notices for a month.

**Scheduled at 02:00 Europe/Stockholm**, not midnight: interest is counted in
whole days from the due date, so a run landing on the wrong side of midnight
charges a day too many or too few.

---

## 33. BullMQ gets its own Redis connection

**Decision:** A separate connection with `maxRetriesPerRequest: null`.

**Why:** workers BLOCK — BullMQ waits for jobs with blocking commands that
occupy the connection entirely. Sharing the app's connection would stall every
rate-limit check behind an idle worker. And the two have opposite needs: a
request should fail fast, a worker should wait through a blip.

**Related gotcha, found by a smoke test:** BullMQ rejects a colon in a queue
name, because it builds its own keys as `prefix:queueName:...`. Namespacing
goes in `prefix`. The failure is at construction, at runtime — and because our
queues are created lazily, 287 tests passed while the server could not boot.

---

## 34. Three layers of webhook idempotency

**Context:** Stripe guarantees *at least once* delivery and retries for days.

**Decision:**

1. `ProcessedWebhookEvent` claims Stripe's event id as a primary key. One
   INSERT; a conflict means we have seen it. **Atomic** — a SELECT-then-INSERT
   would let two simultaneous retries both find no row and both proceed.
2. `markPaid` matches only `SENT` or `OVERDUE`, so the same payment arriving
   as a *different* event still cannot be applied twice.
3. Unhandled event types return 200, so Stripe stops retrying things we will
   never act on.

Layers 1 and 2 are genuinely separate: the same payment can arrive as two
events, and the same event can be delivered twice.

**The claim happens before the work.** Recording afterwards would let a crash
in between turn the retry into a double payment.

Verified with five concurrent deliveries of one event producing exactly one
`PAYMENT_RECEIVED` row.

---

## 35. External providers sit behind a stub-capable boundary

**Decision:** `lib/mailer.ts` and `lib/stripe.ts` each have a real path and a
stub path behind one interface. Nothing above `lib/` knows which is active.

**Why:** the whole payment and email flow can be built and tested without an
account, and turning on the real thing is a configuration change rather than a
code change.

**The stubs are not no-ops.** The Stripe stub signs and verifies with the same
HMAC-SHA256 scheme Stripe uses, so the signature path — including rejection of
a forged one — is genuinely exercised. A stub that accepted anything would
leave the most important check in the payment flow untested until production.

**Production cannot run on stubs:** `env.ts` refuses to boot without the real
keys when `NODE_ENV=production`. A convenience that can ship by accident is
not a convenience.

---

## 36. The demo environment is disposable, and one file may delete ledger rows

**Context:** a public showcase needs data a stranger can log in and break,
and it needs to be intact again the next morning.

**Decision:** `src/demo/seed.ts` wipes every table and rebuilds a dataset.
It is the only code in the repository that deletes a `Transaction` or an
`AuditLog` row.

**Why it is safe:**

1. It refuses to run in production unless `DEMO_MODE=true` is set explicitly.
2. It deletes everything or nothing — there is no "remove this invoice" path
   that a later feature could quietly reuse.
3. It lives in its own folder, outside the layered architecture, so nothing
   in `services/` or `repositories/` can import it by accident.
4. The nightly reset worker and the `GET /demo` route are constructed only
   when the flag is on. In a real deployment they do not exist, rather than
   existing and refusing.

**The data is produced by the real code paths.** Invoices go through
`invoice.service`, payments through the same repository function the Stripe
webhook uses, and overdue interest comes from running the actual nightly job
against a past date. Only timestamps are then moved into the past. A seed that
inserted rows directly would drift from the real rules the first time a rule
changed.

**Rejected:** a `?demo=1` flag on the frontend with hardcoded credentials.
The API decides whether it is a demo; the frontend asks `GET /demo` and shows
the buttons only if it answers. One source of truth, and no credentials in a
JavaScript bundle that is not in demo mode.

**Amendment 2026-12-18: the reset also runs on boot when the data is
stale.** The 03:00 cron only fires in a process that is awake, and Render's
free instance sleeps after 15 minutes without traffic. The live demo went
unreset from 2026-10-12 to 2026-12-18, so after the multi-tenancy deploy it
still had one company and the second company's login button failed. Now
every boot in `DEMO_MODE` (a visitor, the daily keep-awake ping, a deploy)
asks `src/demo/staleness.ts` whether a 03:00 Stockholm has passed since the
last reset, and if so queues one reset on the same queue as the nightly job
(`src/demo/catchUp.ts`).
- *Last reset* is the oldest `createdAt` of the three demo logins, read from
  the database (every reset recreates them; a missing one means a broken
  demo, which is always rebuilt). Not a Redis key: Render's Key Value may
  evict keys, and a lost marker would mean a wipe on every boot.
- *Not "older than 24 hours":* the daily ping lands at roughly the same time
  each day, so 23 h 59 min apart is common and a 24-hour rule would skip
  every second day.
- *One job per demo day:* the job id is the demo day (a day that turns at
  03:00), so many boots queue one reset. A calendar-day id would drop a
  needed reset when boots come at 01:00 and 04:00 on the same date.
- *Accepted:* the check is not awaited, so the server listens at once. For
  about a minute after a cold start (55 s measured on Render on 2026-12-18)
  a login can fail or show a half-built demo while the reset runs. The other
  choice, rebuilding before listening, would add that minute to every cold
  start that needs a rebuild.
- *Honest log:* BullMQ ignores a duplicate id silently, so the catch-up asks
  the queue first and logs `already-queued` with the job's state.
  `completed`/`failed` while still stale means today's reset ran and the
  demo is broken anyway; the next demo day tries again (re-adding on every
  boot could repeat a failing wipe on every wake-up).
- *Accepted (review, 2026-12-18):* a job queued just before the process dies
  runs on a later boot with its old `runAt`, so that dataset is dated a day
  or more back until the next demo day. And the scheduler's two lines that
  call the catch-up have no test of their own (testing them means starting
  real workers and cron); the logic they call is covered.

---

## 37. The dashboard reads the ledger, not the invoices

**Decision:** "invoiced this month" and "received this month" are sums over
`Transaction` rows by date. "Outstanding" and "overdue" are sums over
`Invoice` by status.

**Why:** the two questions are different. What is owed *now* is current state,
and the invoice table holds it. What *happened* in March is an event with a
date, and the ledger is the record of events. Reading "received" from
`Invoice.paidAt` gives the same answer today and a different one the day a
payment is corrected — the ledger keeps the original row and adds an
adjustment; `paidAt` just changes.

**The one raw query:** Prisma's `groupBy` cannot truncate a timestamp to its
month, so the monthly series is a `$queryRaw` tagged template with
`date_trunc('month', "createdAt" AT TIME ZONE 'Europe/Stockholm')`. Tagged
template, so the date is a bound parameter; the time zone conversion, because
an invoice sent at 00:30 on the 1st in Stockholm is still the 31st in UTC and
would land in the wrong month.

**Nothing is stored.** A dashboard that caches its own totals is a second copy
of the truth, and two copies drift.

---

## 38. PDFs are rendered on request, never stored

> **Superseded for issued documents by ADR 56, round 7 (2026-12-09):** an
> issued invoice or credit note is rendered once, at issue, and the stored
> bytes are served. Drafts are still rendered on every request.
>
> **Also amended by ADR 56, phase 4:** the seller printed on a document is
> the organization's details, snapshotted onto the invoice when it is
> issued, not `env.COMPANY_*`. A seller who edits its address later changes
> its next invoice, never one already sent.

**Decision:** `GET /invoices/:id/pdf` renders the document from the invoice
row every time, with `@react-pdf/renderer`, behind the same ownership check as
the JSON endpoint.

**Why render, not store:** the invoice row *is* the record. A stored file is a
second copy that can disagree with it. A sent invoice is frozen, so
regenerating always yields the same document; a draft or an overdue invoice
changes, and a cached file would show yesterday's amount.

**Why React for a PDF:** the library describes a document as components laid
out with flexbox. The alternative, pdfkit, is a pen: every label at an x/y
coordinate, and a table is a page of arithmetic. For a document whose layout
must not break when a description wraps, flexbox wins. React in the backend
exists for this one purpose and touches no DOM.

**What the document must contain** is decided by mervärdesskattelagen, not by
taste: invoice number from the unbroken series, issue date, seller's
organisation and VAT numbers, both parties' names and addresses, the taxable
amount and VAT *per rate*, and the words *Godkänd för F-skatt*. The late-fee
terms are printed because the reminder fee may only be charged if the invoice
said so in advance.

**The OCR reference** is derived from the invoice number — digits, a length
digit, a Luhn check digit — the scheme Bankgirot uses, so a customer's bank
rejects a mistyped reference before the money leaves. Derived on every render
rather than stored, so it cannot disagree with itself.

---

## 39. The frontend forgets where you were after a deliberate logout

**Context:** the route guard remembers the path an unauthenticated visitor was
heading to, so that login can send them back. Good for an expired session or a
deep link from an email.

**Decision:** after the user presses "log out", the guard drops that memory.

**Why:** the next person to log in on that browser may be someone else, and
"return to the invoice the previous user was reading" is not a feature. It was
found by the smoke test: logging out as the admin and in as a client landed the
client on the admin's last invoice — harmless because the API scopes by owner,
but wrong. `AuthProvider` exposes `hasLoggedOut`; the guard consults it.

---

## 40. A sent invoice is corrected by a credit note, never edited

**Context:** an invoice went out with the wrong amount. Every CRUD tutorial
answers with an edit form; bokföringslagen does not allow it.

**Decision:** `POST /invoices/:id/credit-note` creates a NEW document — type
`CREDIT_NOTE`, the next number in the SAME series, every line mirrored with a
negated quantity — and moves the original to `CREDITED`. Five writes in one
transaction: the status change (guarded by expected status in the WHERE
clause), the new document, a `CREDIT_NOTE_ISSUED` row for minus the gross,
and a write-off row for any interest and any reminder fee.

**Where the ledger rows go — on the original, not the credit note.** The
ledger follows the receivable: the original's rows now sum to exactly zero,
which is the property a customer or auditor checks. The credit note is the
document that explains why. Rows on the credit note instead would leave the
original's ledger claiming money that will never arrive.

**Same number series**, because the law counts credit notes as invoices. A
separate series would leave gaps in the "real" one that someone must explain.

**Not allowed: crediting a PAID invoice.** That is a refund — money moving
back to the customer, with a Stripe call and its own ledger rows. The
transition table refuses it rather than half-doing it. Partial credit notes
are the other natural extension; full credit came first because it has no
ambiguity about interest and fees (everything is written off).

**Consequence found by test:** a credit note is `SENT` with a due date, so the
overdue job had to learn `type: 'INVOICE'`, or every credit note would turn
overdue the next night and accrue negative interest.

---

## 41. The reminder fee is charged once, by the database

**Context:** lag (1981:739) om ersättning för inkassokostnader allows one
reminder fee of 60 kr per debt — and only if the invoice said so in advance.

**Decision:** `POST /invoices/:id/reminder` charges the fee on the first call
and merely re-sends on every later one. The "once" is `reminderFeeOre: 0` in
the UPDATE's WHERE clause, not a check in the service. Two admins pressing the
button at the same instant cannot both charge.

**Separate column from interest** (`reminderFeeOre` beside `lateFeeOre`),
because they are different legal things — interest compensates for time, the
fee for the cost of chasing — and the PDF, the SIE export and the customer
must see them apart. `totalDueOre()` in `lib/money.ts` is the one place the
three parts are added, so no screen can forget one.

**The terms are printed on every invoice** — "påminnelseavgift om 60,00 SEK" —
precisely because the fee is only chargeable if they were.

**The email goes through the queue**, after the fee is committed. A mail
outage must not lose the fee; a retry must not charge it twice.

**Also wired here:** sending an invoice now emails the customer. The function
had existed since week 3 and nothing called it.

---

## 42. Reports are computed, and exported in the formats accountants use

**Decision:** three admin reports, each a pure transformation of repository
reads, each with `asOf` or a period as an argument.

- **Kundreskontra (aging):** open invoices bucketed by days past due, per
  client, amounts including interest and fees. Bucketing in the service, not
  SQL — the set of open invoices is small and the edges are a business rule.
- **Momsrapport:** net and VAT per rate over documents ISSUED in the period
  (`sentAt`, `to` exclusive). `groupBy` in the database. Credit notes are
  negative lines, so they reduce the period exactly as Skatteverket expects.
- **SIE 4:** every ledger row becomes one balanced verification on the BAS
  chart of accounts: invoices as 1510 against 300x/26xx per VAT rate,
  payments 1930/1510, interest 8313, fees 3590. `buildSie` throws on a
  verification that does not balance — better here than in the auditor's
  import.

**CSV is Swedish CSV:** semicolon separator (a comma is the decimal
separator here), UTF-8 BOM (or åäö arrive as Ã¥Ã¤Ã¶), CRLF, and a leading
tab before `=`, `+`, `-`, `@` so a customer-typed description cannot execute
as a formula when opened in Excel.

**SIE is CP437:** the 1990s encoding the specification names and every
importer accepts. Only the Swedish letters need mapping; anything else
non-ASCII becomes a visible `?` rather than a silently wrong byte.

**The SIE export is audited** — a GET with no side effect on our data, but
the moment the ledger leaves the system.

---

## 43. The audit log is readable, and still only ever appended

**Decision:** `GET /audit-log` (admin) pages the log with filters on action,
user and resource. The repository gains a read function beside its one
insert. There is no route, service or repository function that updates or
deletes an entry — the invoice page's "Händelser" panel and the log screen
are views of rows that cannot change.

**Every invoice response carries its ledger** (`ledger[]`), for both roles.
The customer sees where the number came from; a figure with a visible
explanation is disputed less than one that changed overnight.

---

## 44. The API reference is assembled from the validators, and tested against the routes

**Decision:** `GET /docs` serves Swagger UI over a document built in
`src/docs/openapi.ts`. Request bodies and query parameters come from the Zod
schemas via `z.toJSONSchema`; the route list and response shapes are written
by hand.

**Why not `@fastify/swagger`:** the routes validate in controllers with
`schema.parse`, not through Fastify's schema option. Moving validation into
Fastify to generate docs would mean a second error format, changes to the
error handler and every test — for documentation.

**The risk of a hand-written list is drift**, so `openapi.test.ts` parses
`printRoutes()` and checks both directions: every registered route is
documented, every documented route exists. A route added without a docs entry
fails CI.

**Public**, because the document describes shape, not data, and the frontend
bundle reveals the endpoints anyway. One line moves it behind the admin role.

---

## 45. Three kinds of test, each at the boundary it can actually reach

| Kind | Where | Runs against | Answers |
|---|---|---|---|
| Backend integration (bun:test) | `backend/tests` | real Postgres + Redis | do the rules hold under concurrency, rollback, TTL |
| Frontend unit (Vitest + Testing Library) | `frontend/src/**/*.test.tsx` | jsdom, `fetch` faked | do components render what they are given; is the login error shown verbatim |
| End to end (Playwright) | `frontend/e2e` | a browser, the built app, the real API, seeded demo data | does the whole thing work: write → send → PDF → webhook → PAID |

**What the e2e test is for:** the one path where a bug in any layer shows up
as a wrong word on a screen. It signs the Stripe webhook with the stub
secret, exactly as the backend test does, and then reads the ledger off the
page. One such test; the rest of the confidence comes from the cheaper
layers.

**Vitest rather than bun:test for the frontend:** it shares Vite's config,
so JSX, Tailwind and `import.meta.env` behave as in the app, and jsdom is a
setting. The backend needs none of that.

---

## 46. Error tracking is optional and reports nothing personal

**Decision:** Sentry, behind `SENTRY_DSN` on the API and `VITE_SENTRY_DSN` in
the browser. Without a DSN the SDK is never initialised.

**Only unexpected errors are reported** — the error handler's branch 5, the
one that becomes a 500. A wrong password, a 404, a business-rule refusal are
outcomes, not errors, and reporting them would bury the real ones.

**Tagged with the request id** the client was shown, so "error req-42" from a
user leads to a stack trace without grepping logs.

**`sendDefaultPii: false`, no tracing, no replay.** An error report exists to
find a broken code path, not to watch a user.

---

## 47. The refresh cookie is SameSite=Strict, unless the deployment says otherwise

**Context:** the first production deploy put the frontend on vercel.app and
the API on onrender.com. Logging in worked; reloading the page logged you out.

**Why:** the refresh token lives in an httpOnly cookie set with
`SameSite=Strict`, the strongest CSRF protection a cookie can have — the
browser never attaches it to a request that originates from another site.
vercel.app *is* another site from onrender.com's point of view, so the
refresh call on page load carried no cookie. A comment in the auth controller
had predicted exactly this in week 1.

**Decision:** an explicit switch, `CROSS_SITE_COOKIES=true`, that changes the
cookie to `SameSite=None; Secure`. Default off, so the strict cookie stays
wherever frontend and API share a site.

**What still protects the refresh endpoint in that mode:** CORS. Another site
can *send* the request with the cookie, but the allowlist means its script
cannot *read* the response — and the access token is in the body, not in a
cookie, so a forged refresh yields the attacker nothing. The cookie is also
scoped to `/auth`, so it never reaches an endpoint that changes data.

**Rejected:** a custom domain with the API under `api.fakturly.se`, which
would make the two "same site" again and keep Strict. Right answer for a
company, one more account and DNS setup for a demo. Recorded as the upgrade
path.

---

## 48. Webhook verification goes through the SDK's async path — a Bun lesson

**Context:** the first real Stripe payment in production was refused with
400 "Invalid signature" for an hour. The secret was correct. The stub path
had passed every test.

**Cause:** under Bun, Stripe's SDK selects a WebCrypto provider whose HMAC is
asynchronous. The synchronous `constructEvent` throws
"SubtleCryptoProvider cannot be used in a synchronous context" before
comparing anything, and our catch reported it as a bad signature. Under Node
the default provider is synchronous, so the same code works — which is why
nothing in the ecosystem's examples warns about it.

**Decision:** `constructEventAsync`, always. The verification function is
split so the real SDK path takes the client as an argument, and a unit test
runs it with a dummy key and a header the SDK itself signed. The stub path
proved the surrounding logic; only the real SDK could prove this.

**Broader lesson, recorded because it will recur:** a stub that mirrors the
real thing tests everything except the real thing's runtime behaviour. For a
boundary that decides whether money is recorded, one test must go through
the real library.

---

## 49. The UI is hand-built on a small token set, with no component library

**Context:** the first frontend was functional and looked like a spreadsheet.
A portfolio project is judged in its first three seconds, and a financial
product is expected to look like one.

**Decision:** a redesign on Tailwind 4 with a deliberately small token set in
`index.css` — one accent hue, one "ink" for dark surfaces, one reserved
colour for money that arrived — Inter for its tabular figures, and every
component still written by hand in `ui.tsx`. Sidebar navigation in the app,
because finance software is used for hours across many sections and a
vertical list with icons scans faster than a row of words. The landing page's
hero is a real invoice card whose ledger writes itself in, built from the
same formatting functions the app uses, because the ledger is the product.

**Rejected:** a component library (shadcn, MUI). It would look polished in an
afternoon and leave nothing explainable — the whole point of this project is
that every line can be defended. Also rejected: stock illustrations. Every
visual on the landing page is a working component showing real behaviour.

**Two rules the pass reinforced:** motion is used twice, briefly, and honours
`prefers-reduced-motion`; and a plain CSS rule outside Tailwind's layers
outranks a utility on the same element — the hero was white for one build
because a `background` shorthand reset the colour a utility had set.

---

## 50. Hardening after the public launch — what an audit of the live demo found

**Context:** the day the demo link went public, the code was audited as a
stranger would read it. Nine findings, none exploitable for money, several
worth fixing before more people clicked. Recorded here because each one is
the kind of thing a reviewer asks about.

| Finding | Fix |
|---|---|
| A demo admin could email anyone from our domain, and the seed's scenery clients had plausible real addresses | Demo mode never uses the real mail provider; seed domains are `example.se` |
| The public audit log showed every visitor's IP, browser and typed-in email | Demo mode records who and what, never from where |
| A client could choose its own IP — and rate-limit bucket — via `X-Forwarded-For` | Three attempts, each verified against production. `trustProxy: 1` (last entry): still forgeable. `trustProxy: true` (first entry): still forgeable — Render's docs say the real IP is first, but `/health/whoami` shows the chain is *client-sent, real, hop, hop*. Final: `CLIENT_IP_HEADER=cf-connecting-ip`, the header Cloudflare overwrites, read by `lib/clientIp.ts` for the limiter and the audit log. The lesson is the endpoint: the only way to know what a proxy does is to look from outside |
| The webhook claimed the event id and *then* did the work; a failure in between made the retry a "duplicate" and lost the payment | Claim and `markPaid` in one transaction; a failure rolls the claim back |
| Two open checkout links for one invoice; a second payment was silently discarded | The previous session is expired when a new link is made; an unapplied payment writes `PAYMENT_UNAPPLIED` to the audit log and the error log |
| `clearCookie` on logout lacked the cross-site attributes, so browsers kept the dead cookie; nothing stopped a hostile page posting to `/auth/logout` with the cookie | Same attributes on clear; an `Origin` check on refresh and logout |
| Five wrong guesses on the public demo admin locked it for everyone | No hard lock in demo mode; the progressive delay stays |
| Swagger UI from a CDN with no integrity check, on the API's origin | SRI hashes, a CSP, no persisted authorisation |
| A replayed *revoked* token wrote a theft alert every time; rotate and issue were two writes | Revoked checked first; rotate + issue in one transaction |

**Also fixed, from the "silly mistakes" list:** negative amounts in CSV were
being tab-prefixed as formulas and became text in Excel; `dueDate` was
unbounded, so a typo of 2020 would charge six years of interest overnight;
the number series used the server's UTC year rather than Stockholm's; three
comments described code that had since been written.

**Static analysis, for the record:** Snyk Code reports seven items on this
tree. Three are the report downloads, where its taint analysis follows the
chosen date through `fetch` into a blob URL; the browser never composes a
filename, the server names every download via an exposed
`Content-Disposition` header. Two are the Stripe stub's signing key (ADR 35,
unreachable in production) and two are the public demo logins (ADR 36).
Each was read against the code and left as is; a finding that is understood
and documented is worth more than one suppressed.

**Known and left:** a forgotten-password flow does not exist (the pieces do,
no route issues a reset); `User.failedLogins` and `Invoice.idempotencyKey`
are dead columns; a paid amount that differs from the amount due is recorded
as paid with a loud log line rather than as a partial payment. Each is a
scope decision, not an oversight, and each is the next thing to build.

---

## 51. Liveness never touches the database, and every dependency has a timeout

**Context:** on 2026-09-23 the live API stopped answering. TLS worked; no
response ever came back. The cause was three reasonable choices adding up:

1. Render's health check was `/health/ready`, which runs `SELECT 1`, and
   Render calls it every few seconds.
2. UptimeRobot kept the Render service awake so the nightly demo reset runs.
3. Neon's free plan has a monthly compute quota and only stops spending it
   after 5 idle minutes — which, with (1) and (2), never happened.

Seventeen days after launch the quota ran out and Neon paused the project.
Render then restarted the app on failed health checks, and each restart
died in `prisma migrate deploy`. Meanwhile nothing in the request path had a
timeout, so requests did not fail — they hung.

**Decision:**

| Change | Why |
|---|---|
| Render's health check and the pinger use `/health` | Liveness asks "is the process up". It must not cost database compute, and a restart cannot fix a database outage anyway |
| `/health` is exempt from rate limiting | The limiter lives in Redis; liveness must not depend on it |
| pg: `connectionTimeoutMillis` 5 s, `statement_timeout` 15 s | pg's default is to wait forever. Verified: against an unreachable host the old code hung until killed, the new code fails in 5.0 s |
| ioredis: `connectTimeout` 3 s, `commandTimeout` 2 s on the app connection | Every request passes the limiter; a Redis outage cost 30–40 s per request. Not on BullMQ's connections, which block by design |
| Fastify `requestTimeout` 30 s | The last-resort cap for anything the driver timeouts miss |
| `/health/ready` capped at 3 s as a whole | A readiness check that hangs tells the caller nothing |
| `buildApp()` failures are caught and logged in `server.ts` | A dead dependency at boot reads as one clear line, not an unhandled rejection |

**Trade-off:** Render no longer notices a database outage by itself. That is
the point — it could only answer one with restarts. `/health/ready` still
exists for a human or a monitor that should check the whole stack, at a
frequency that lets Neon sleep (UptimeRobot on `/health/ready` every 5
minutes is exactly the mistake; once an hour is fine).

**Lesson:** on a metered free tier, the monitoring is part of the bill.

---

## 52. Dependency updates: in-range by default, overrides only within a major

**Context:** `bun audit` on 2026-09-23 reported 22 known vulnerabilities in
the backend (9 high). The ones that mattered were in `fastify` < 5.12.1,
including an `X-Forwarded-*` spoofing bug under `trustProxy` — the exact
feature ADR 50 had to work around.

**Decision:**

- `bun update` — minor and patch versions inside the existing `^` ranges.
  Major versions (ioredis 6, Sentry 11, TypeScript 7, Prisma 8) are left for
  their own change: a major is the maintainer saying "this may break you".
- Transitive packages still pinned to a vulnerable version by their parent
  are forced with `overrides` — **only within the same major**: `fast-uri`
  ^3.1.6, `find-my-way` ^9.7.0, `mysql2` ^3.24.4.
- **Stripe stays on `~22.5.0`.** 22.6 moves the pinned API version, and the
  SDK had no vulnerability. A payment API change does not ride along with a
  security fix; it gets its own change and a read of Stripe's changelog.

**Result:** 22 → 1. The remaining one is `deepmerge-ts` < 8, pinned exactly
by `@prisma/config`. The fix is a major, and its only input is our own
`prisma.config.ts` — never request data — so it is not reachable by an
attacker. It resolves when Prisma bumps it.

---

## 53. Supabase, with TLS verified against its own CA — tested, not assumed

**Context:** after ADR 51 the database moved from Neon to Supabase: back
online the same day instead of at the next billing cycle, and free compute
with no hourly quota. Supabase's certificates chain to a private root
("Supabase Root 2021 CA"), so TLS needs that CA — and the app's `pg` pool and
the Prisma CLI (`migrate deploy`) read TLS settings differently.

**How it was tested without a password:** TLS completes before
authentication, so connecting as a *non-existent* tenant separates the two —
"tenant not found" means the certificate was accepted. Nothing touched the
real project, and no failed logins counted against it.

| Consumer | Setting | Right CA | Wrong CA | Wrong host |
|---|---|---|---|---|
| pg | `sslmode=require` in URL, no CA | rejected | | |
| pg | `ssl: { ca }` | ✅ | rejected | rejected |
| pg | `ssl: { ca }` **and** `sslmode` in URL | rejected — the URL replaces the CA | | |
| Prisma CLI | `sslmode=require` | connects **without checking** | | |
| Prisma CLI | `sslmode=verify-full&sslrootcert=` | ✅ | **accepted** | — |
| Prisma CLI | `sslmode=require&sslaccept=strict&sslcert=` | ✅ | rejected | rejected |

Prisma CLI rows measured in the production image (Linux); on macOS the strict
mode rejects even the right CA. The `verify-full` row is the one that would
have shipped on a positive test alone — it only showed up by also testing a
wrong CA.

**Decision:**

- The root CA is committed at `backend/certs/`, fetched from Supabase's
  download URL over HTTPS and matched against the root the server presents
  (SHA-256 `80:70:25:AD…E6:CA:FA`).
- `DATABASE_URL` stays exactly as Supabase gives it; `DATABASE_CA_CERT` names
  the CA. `lib/databaseTls.ts` derives `ssl: { ca }` for the pool and the
  `sslaccept=strict&sslcert=` URL for the CLI.
- Fail closed: production refuses to boot without TLS on the database, and
  every environment refuses a CA plus `ssl*` URL parameters.
- Session pooler, port 5432: the direct host is IPv6-only on the free plan
  (Render has no IPv6 egress), and the transaction pooler breaks the
  migration lock.

**Trade-off:** Supabase pauses a free project after about a week without
database activity. The daily cron jobs are that activity; `/health` is not.

**Amended 2026-10-05 — that assumption failed.** The project was paused, and
the API crash-looped on `migrate deploy`. The cron jobs are `node-cron` inside
the API process, so they only run while Render's instance is awake at
02:00/03:00 — a dependency this ADR did not name. A scheduled GitHub Actions
workflow (`keep-database-awake.yml`) now calls `/health/ready` once a day.
That is one `SELECT 1`, from a scheduler that is independent of Render; on
Supabase's free plan, where the database runs 24/7 regardless, it costs
nothing. It does not contradict ADR 51 — that was about a query every few
seconds against an hourly compute quota.

---

## 54. Supabase's Data API is locked out: RLS everywhere, no grants to anon

**Context:** Supabase publishes every table in `public` through its REST
"Data API" (PostgREST) and, by default, grants the `anon` and `authenticated`
roles full access to new tables. The anon key is public by design — Supabase
expects it in browser code, with Row Level Security as the protection.

Checked right after the first migration on 2026-09-23: all 12 tables had RLS
off and `anon` could SELECT and INSERT. With the project's anon key, anyone
could have read `User` (password hashes) and `RefreshToken`, or appended rows
to `Transaction` — the append-only ledger (ADR 2) that is only written through the
service layer — without touching our API. Fakturly never uses the Data API.

**Decision:** migration `20260923160000_lock_down_supabase_data_api`:

- RLS enabled on every table, **no policies** — deny for any role that does
  not bypass RLS. The app connects as `postgres` (BYPASSRLS) on Supabase and
  as the table owner elsewhere, so it is unaffected.
- `REVOKE ALL` on tables, sequences and functions from `anon` and
  `authenticated`, plus `ALTER DEFAULT PRIVILEGES` so future tables start
  closed. Guarded by the roles existing, so plain Postgres (local, CI) skips it.
- `tests/integration/rls.test.ts` fails if any table lacks RLS, so the next
  migration cannot quietly reopen this. Shown to fail before the migration
  (listing all 12 tables) and pass after.

**Verified on Supabase:** every table `rls = true`, anon/authenticated
privileges `false`; a table created afterwards (inside a rolled-back
transaction) is not granted to either role; the app still reads its data.

**Also recommended, outside the code:** switch the Data API off in the
Supabase dashboard. Two locks, either one sufficient.

---

## 55. Hardening, round two — what the post-outage audit found

**Context:** the audit after the 2026-09-23 outage (ADR 51) found no
critical issues, and a set of medium and low ones. None was being
exploited; each was cheap to close.

| Finding | Fix |
|---|---|
| `/health/whoami` public in production: a live test bench for which forged header moves your rate-limit bucket | Removed. It did its job (ADR 50); the ADR keeps the lesson |
| With `CLIENT_IP_HEADER` set but the header absent, `clientIp` fell back to `request.ip` — read from client-written `X-Forwarded-For` | Falls back to the TCP peer (`socket.remoteAddress`), which cannot be forged |
| IPv6 rate-limit buckets per full address: one subscriber's /64 is 2^64 buckets | Keyed per /64 (`rateLimitKey`); IPv4-mapped addresses fold to IPv4. Audit rows keep the full address |
| Argon2id unbounded: logins from many IPs (invisible to the per-IP limit) could saturate a fraction-of-a-CPU instance | A gate: 2 at once, 20 waiting, then 503 + `Retry-After` (`ServiceBusyError`). Outside the `try` in `verifyPassword` — inside, "busy" would read as a wrong password and count against the account. The dummy verify uses the same gate, so timing still says nothing |
| Nothing stopped `DEMO_MODE` with a live Stripe key | Refused at boot, any environment (`sk_live_`, `rk_live_`) |
| `FRONTEND_URL` silently defaulted to localhost in production; a trailing slash broke CORS | https required in production; trailing slashes stripped |
| Set-password tokens printed to Render's logs by the console mail transport | Redacted in production; printed in full locally, where the log is how an invite gets finished |
| The set-password link carried the token in `?token=` — sent to Vercel with the page load, kept in history | Moved to the fragment (`#token=`), which browsers never send; the page wipes it from the address bar. Old `?token=` links still work until they expire |
| Any error with a 4xx `statusCode` had its message forwarded — Stripe SDK errors carry 400 and name session ids | Only Fastify's own errors (`FST_…`) pass through; anything else is a 500, reported to Sentry |

**Tests:** startup rules run `env.ts` in a child process per case
(`env-rules.test.ts`), since it exits on failure. `SetPasswordPage.test.tsx`
checks the token is read from the fragment and gone from the URL before the
user types.

**Found while testing:** three back-to-back e2e runs from localhost hit the
login rate limit (5/min per IP, in Redis, so it outlives a run). The limiter
working as designed; recorded because it will look like a flaky test next time.

---

## 56. Multi-tenancy: every row belongs to an organization

*Built in six phases on one branch, merged as one PR. Final as of phase 6
(2026-12-17): everything below is built. A change after the merge gets a
dated amendment note here or an entry of its own.*

**Context:** Fakturly had exactly one seller, described by `env.COMPANY_*`,
and every admin saw every row. A real invoicing SaaS serves many companies
from one deployment. Every later feature (Bankgiro payments, Fortnox, Peppol)
is per company, so tenancy comes first and everything after is built
tenant-scoped from day one.

**Decision — shared tables with a tenant column.** One database, and
`organizationId` on the tables that hold a company's data. A database or
schema per tenant isolates harder but multiplies migrations, connections and
backups by the number of customers. The price of the shared design is that
isolation depends on every query filtering by tenant, so it is enforced in
three layers: composite foreign keys in SQL, an explicit
`organizationId`-first parameter on every tenant repository function, and a
cross-tenant test suite with a coverage guard. All three are built; the
phases below say when.

**Phase 1 — every user belongs to an organization:**

- `Organization`: name, `orgNumber` (unique), address, email; optional
  `vatNumber` (not every business is VAT-registered) and `bankgiro` (card-only
  is possible); `fSkatt` (default true), `paymentTermsDays` (default 30).
- `User.organizationId` NOT NULL, foreign key `ON DELETE RESTRICT`: deleting a
  tenant that still has users is refused, never cascaded.
- **Migration as expand → backfill → contract**, in one transaction: add the
  column nullable, insert `org_default` **only if `User` has rows**, backfill,
  then `SET NOT NULL`. A `DEFAULT` would have passed too, but would have
  stayed on the column and filed every future user under that org. A fresh
  database stays empty instead of gaining a phantom company. The placeholder
  uses what were then `env.ts`'s `COMPANY_*` defaults, since a migration
  cannot read the environment. Its organisationsnummer `559123-4567` fails the
  Luhn check digit (as does that bankgiro), so the defaults were changed to
  `559123-4561` / `SE559123456101` in the review round. The applied migration
  is left as it is, because editing it would change its checksum. Phase 2's
  migration corrects the row with an `UPDATE` and adds
  `CHECK ("orgNumber" ~ '^[0-9]{6}-[0-9]{4}$')`. A deployment that set its own
  `COMPANY_*` corrects the row once in the company settings (later); the demo
  replaces it at its next reset.
- **This migration breaks the previous release. Accepted, and documented.**
  Old code creates users without `organizationId`, which is now NOT NULL.
  The container runs `migrate deploy` on boot, and Render keeps the old
  instance serving until the new one is healthy. So the old code meets the
  new schema in three situations:
  - **during a rolling deploy:** `POST /clients` fails until the switch;
  - **after a failed boot:** the new code fails after migrating, the old
    instance keeps serving, and the failures continue indefinitely;
  - **at the nightly demo reset:** the old code wipes everything, then fails
    to create the admin, which leaves the demo **empty**.

  The zero-downtime alternative is two releases: nullable first, NOT NULL
  once no old code runs. That doubles the deploys for a demo with no real
  tenants yet, so it was rejected. **Rollback:** before rolling back the code,
  run `ALTER TABLE "User" ALTER COLUMN "organizationId" DROP NOT NULL;`. The
  old release then boots (its `migrate deploy` reports no pending migrations
  and does not object to the newer one) and can create users again.
  **Rolling forward again** needs the reverse by hand, because the migration
  is already recorded as applied and will not run twice: backfill the NULLs,
  then `SET NOT NULL`. The whole cycle was rehearsed on a scratch database,
  and the steps are in `docs/deployment.md`. *(Phase 2: once its migration
  has also run, which is the normal case since both ship in one release, SQL
  alone no longer reverses it. Customer logins leave their organization and
  the number series changes its key. The rollback is then the backup taken
  just before the deploy; `docs/deployment.md` says so first.)*
- **`org` claim in the access token, required.** An opaque id, not PII, so
  scoping costs no database lookup per request. A token without it fails
  verification. A pre-deploy session therefore gets one 401; the frontend's
  silent refresh then issues a token with `org`, read from the database, never
  copied from the old token. Accepting org-less tokens would have left callers
  with no tenant for up to 15 minutes. Verified against a pre-deploy session
  replayed on the new API: 401 → refresh 200 → retry 200.
- **Found by the security review of this phase:** fast-jwt's `requiredClaims`
  checks presence only, and its `allowedIss`/`allowedAud` skip a claim that
  is *absent*. A token signed with our secret but carrying no `aud` (or no
  `role`) verified. `requiredClaims` now lists `role`, `iss` and `aud` too,
  and `org` must be a non-empty string. The new tests failed against the old
  list before passing against the new one.
- Admin writes take an `Actor = { userId, organizationId }` built from the
  verified token (`toActor`), never two loose strings that type-check in
  either order. `POST /clients` puts the new user in the admin's
  organization; an `organizationId` in the body is stripped by Zod and has no
  path into the service.
- Organizations are created by `bun run org:create` (operator CLI, same Zod
  schema and service as any write, audited as `ORGANIZATION_CREATED` with no
  user). An HTTP route would need a role above ADMIN to guard it, and every
  such role is one more target. The first admin (`bun run seed`) now needs
  `ADMIN_ORG_NUMBER` and is audited as `ADMIN_CREATED`. That is the only way
  an ADMIN comes into existence, so every admin has exactly one such row. The
  seed refuses, with exit code 1, an email that already belongs to another
  organization or to a non-admin. It never promotes a CLIENT, because that
  would be a privilege escalation done as a side effect.
- Identifiers are **normalised before the unique index**: `5591234561` and
  `559123-4561` are the same company and are stored as `559123-4561`;
  otherwise the index would let one company register twice. Format checks
  only for now. The Luhn check digit comes from the identifier library added
  in wave 1, adopted when it merges.
- An organisationsnummer is treated as personal data: for an enskild firma
  it *is* the owner's personnummer. It stays out of error messages, logs and
  the CLI's output, which prints the organization's name and id instead.
- **One user = one organization**, and `User.email` stays globally unique.
  An accountant serving two client companies needs two logins. Accepted to
  keep the token's single `org` claim honest; a membership table is the
  upgrade path. *(Amended in phase 2 for customers — see below. The phase-1
  version left `POST /clients` answering 201 or 409 depending on whether an
  address existed in any organization: a cross-tenant oracle, and a way for
  one tenant to block another's customer.)*

**Phase 2 — tenant columns, scoped writes and single-row reads:**

- `organizationId` on `Client`, `Invoice`, `Transaction` (denormalised: a
  ledger row is never updated, so the copy cannot drift, and ledger reports
  filter without a join) and `AuditLog` (nullable: an unknown email's failed
  login belongs to no organization). Child-only tables (`InvoiceItem`,
  `EmailLog`, the token tables) inherit it from their parent.
- **Composite foreign keys** make a cross-tenant row impossible in SQL:
  `Invoice(clientId, organizationId) → Client(id, organizationId)` and
  `Transaction(invoiceId, organizationId) → Invoice(id, organizationId)`,
  `ON UPDATE RESTRICT`. Prisma accepted them; no fallback was needed. The
  credit-note self-reference stays a plain key: the service reads the
  original scoped, so a credit note can only ever cite its own organization's
  invoice. A composite key there is a candidate for later.
- **Scoping is an explicit first parameter.** Every tenant repository
  function takes `organizationId` first and puts it in every `WHERE`, and an
  update or delete by id alone does not exist (`updateMany` with the
  organization instead of `update`). A wrong organization finds nothing and
  answers 404, byte-identical to an id that never existed. The deliberate
  crossings are few and marked: `findInvoiceByIdUnscoped` (Stripe webhook),
  the nightly overdue job and the email worker (`DELIBERATELY CROSS-TENANT`).
  `grep -rn "Unscoped\|CROSS-TENANT" src` lists them all. Rejected: a Prisma
  extension that injects the filter, since it misses `$queryRaw`
  (`allocateInvoiceNumber`, the dashboard); per-tenant Postgres RLS is the
  next layer down and stays future hardening.
- **One invoice number series per organization and year**
  (`InvoiceNumberSeries @@id([organizationId, year])`,
  `Invoice @@unique([organizationId, invoiceNumber])`), since bokföringslagen
  speaks of a business's own series. The migration gives every organization
  that already issued numbers in a year a counter continuing from the shared
  one, never below it, so no number can be issued twice. One consequence:
  an OCR reference is now unique only per organization, so the BGMax import
  (wave 2) must resolve the organization from the deposit's receiving
  bankgiro.
- `AuditInput.organizationId` is a **required** key whose value may be null.
  The compiler then found all ~25 `record()` call sites, and each one had to
  decide. Optional would have let a call site forget, filing an event under
  no organization forever.
- **A customer buys from many sellers: one login, one customer record per
  seller** (owner's decision, 2026-10-04). Staff keep exactly one
  organization. A customer *login* belongs to none (`User.organizationId`
  NULL, enforced by `CHECK (("role" = 'ADMIN') = ("organizationId" IS NOT
  NULL))`) and reaches each seller through a `Client` row, unique per
  organization on email and on login. This amends phase 1: the `org` claim
  is required on ADMIN tokens and **refused** on CLIENT tokens, and the
  caller type is a union in which only an admin has an organization, so
  `toActor()` cannot be called for a customer. Customer reads are scoped by
  the login's own client ids, across all its sellers. Every invoice carries
  `seller { id, name }` so the portal can group by it. `GET /clients/me`
  returns a list.
- **`POST /clients` answers identically whatever the address already is.**
  New address: a login plus an invite. A customer of another seller: a
  record here plus a `CUSTOMER_ADDED` email (never a second invite, which
  would let this tenant trigger a password change on a login it does not
  own). A staff login elsewhere: a record here and no portal email, since
  that login cannot use the customer portal. This is a known limitation.
  The response stopped carrying the login's id: a cuid begins with its
  creation time, and an "older than now" id would have said "already
  existed". Provisioning uses `INSERT … ON CONFLICT DO NOTHING`
  (`createMany` with `skipDuplicates`), so two sellers adding the same new
  address at once cannot fail each other.
- **Stripe** stays one platform account. The checkout session records the
  organization, and the webhook refuses (and audits as `PAYMENT_UNAPPLIED`)
  a session whose organization differs from the invoice's. A session
  without one predates this change and is accepted.
- The phase-1 placeholder's organisationsnummer is corrected, and the
  stored format is enforced with `CHECK ("orgNumber" ~ '^[0-9]{6}-[0-9]{4}$')`.
  **The demo bankgiro `123-4567` stays invalid on purpose** (owner's
  decision): a wrong check digit means every bank refuses a payment to it, so
  a visitor reading the public demo PDFs can never pay a stranger.
- Verified on the demo data: every row count unchanged; 0 invoice/client and
  0 ledger/invoice organization mismatches; `prisma migrate diff` from the
  migrated database to the schema is empty. On a scratch database with two
  organizations sharing one 2026 counter: both continue from it, a year with
  only deleted drafts stays with the oldest organization, and audit rows land
  where they belong. The isolation suite was shown to fail when the scoping
  of `findInvoiceById` or `updateClient` was removed.
- The backfill `UPDATE`s in this migration are the only updates ever run on
  `Transaction` and `AuditLog`. They fill in a column that did not exist; no
  recorded fact changes.
- **Found by this phase's security review, and fixed:**
  - *The audit trail leaked what the 201 hid.* `INVITE_SENT` was filed under
    the admin's organization only for a brand-new address, so the admin's
    audit view (scoped in phase 3) would have shown "new" versus "already a
    Fakturly user". The invite concerns the login, which belongs to no
    organization, so it is now filed under none. A test asserts the
    organization-visible trail is identical across the cases, and it failed
    against the old filing.
  - *Timing.* The staff branch sent no email and answered 100–300 ms faster.
    Now every branch sends exactly one email; a staff address gets the
    customer-added email without a portal link. What remains is the invite's
    token write (milliseconds against an email's hundreds). **Deferred:**
    moving every provisioning email (the invite, the customer-added email
    with and without its portal link) onto the BullMQ queue would close the
    gap completely. The request would then do identical work in every case,
    at the cost of invites becoming asynchronous. The same move hides a
    second thing the timing tells: for another seller's customer, whether
    they ever accepted their invite (a pending login gets a fresh invite and
    its token write, an activated one the customer-added email).
  - *Cascades into append-only rows.* Every foreign key to `Organization` is
    now `ON UPDATE RESTRICT`, not Prisma's default `CASCADE`. An
    organization's id never changes, and if it ever did, it must not
    silently rewrite ledger or audit rows.
- **Phase 2 review:**
  - *A login that never chose a password is not "existing" in the sense
    that matters.* A second seller adding a customer whose first invite went
    unanswered (or expired) used to send "log in with your usual password"
    to someone who never had one. Now `User.passwordSetAt` records when the
    owner chose a password: set on redeeming an invite or reset (not by the
    silent rehash at login), set by the seed for admins and the demo's known
    customer, and backfilled once. A pending login gets a fresh invite
    instead; issuing it voids every earlier link. The backfill reads the
    **audit log** (`PASSWORD_SET`/`PASSWORD_RESET`, else the first
    `LOGIN_SUCCESS`), not used `PasswordToken` rows. Issuing any new token
    marks the outstanding ones used *without* redeeming them, so a
    re-invited or reset-requesting customer who never chose a password
    would have looked activated. Rehearsed on a scratch database, one user
    per case.
  - *Audit backfill, staff only.* The `tenant_scoped_data` backfill files a
    row under an organization through its acting user only when that user is
    staff. A customer's own events belong to no organization, exactly as
    they are written at runtime.
  - *Every write refuses on its own.* The routes load an invoice through a
    scoped read before writing, so route tests mostly prove the read. Each
    scoped write is now also called directly with the wrong organization and
    must match nothing and change nothing. Removing the organization from
    `markSent` or `chargeReminderFee` fails those tests.
- **Round-3 review** (low findings, fixed at the start of phase 3):
  - *A wrong NULL corrects itself.* A successful login sets
    `passwordSetAt` if it is still NULL: provisioning stores a random
    password that is never sent, so a login that knows its password chose
    it. One conditional write (`WHERE "passwordSetAt" IS NULL`), on the
    first such login only.
  - *Repeat reminders and checkout links guard on the status too.*
    `markReminderSent` and `attachCheckoutSession` now match only an
    outstanding (SENT/OVERDUE) invoice, and the services act on their
    result: a reminder for an invoice paid a moment ago answers 422 and
    sends nothing; a checkout link made as the old one was paid is expired
    at once, and the payment's id (same column) is no longer overwritten.
    Both races are forced in tests with `spyOn`.
  - *A credit note writes before it reads.* The cancelling `updateMany` is
    now the first statement, so the direct wrong-organization test reaches
    it (and fails without its `organizationId`), and the fees to waive are
    read under the row lock the update holds — read before it, a late fee
    committed in between would have been missed and the ledger would not
    sum to zero.
  - *The organisationsnummer is checked, not just shaped:* the validator
    uses `isValidOrganisationsnummer` (Luhn, third digit ≥ 2) from ADR 57's
    `lib/personnummer.ts`. The stored form and the database CHECK are
    unchanged. A sole trader, whose number is a personnummer, cannot be a
    tenant yet.
  - *A second seller's invite voids the first seller's link.* Accepted: the
    newer link sets the password of the same login, which then reaches both
    sellers. What makes it confusing is that the email does not say who is
    inviting; phase 4 names the seller in invite emails and adds a
    "resend invite" for a customer who has not yet chosen a password.
  - *A migration was edited after it was applied.* `tenant_scoped_data`
    (the staff-only audit backfill above) was changed in place during the
    phase 2 review. Allowed only because phase 2 had never left this
    branch: the one database that had applied it was rebuilt. Once a
    migration has run anywhere else it is frozen (Prisma checksums it, and
    production has recorded it), and a fix is a new migration.
- **A rule for phase 3's audit view:** it must filter on `organizationId`
  and nothing else — never "rows whose user is one of my staff". An invite's
  row is filed under no organization but carries the inviting admin's
  `userId`. Selecting by staff would show it for a brand-new address and not
  for an existing one, which is exactly the oracle the identical 201 closes.
- **Known, older than this branch:** the nightly demo wipe deletes every
  organization's data (a real tenant must never live on a `DEMO_MODE`
  deployment; a guard is planned with the two-organization demo in phase 6 —
  *built, see phase 6*).
  Customers could see their seller's DRAFT invoices; **decided: hidden from
  the customer portal in phase 3**. A draft was never issued, so it is not
  yet an invoice to anyone but its seller.

**Phase 3 — scoped aggregates, the audit view, drafts, and a guard:**

- **Every aggregate takes `organizationId` first**, like every other tenant
  read: the dashboard (including its one raw-SQL query, `sumByMonth`, which
  an ORM extension would not have seen), the aging, VAT and SIE reports, and
  the audit-log view. An aggregate names no row, so no "is this row mine?"
  check ever ran on it; an unscoped `SUM` is every company's money on one
  admin's screen. The SIE file's `#FNAMN`/`#ORGNR` now name the caller's
  organization; the PDFs and emails follow in phase 4.
- **The audit view filters on `organizationId` and nothing else**, as phase
  2 required. The query-string filters (`action`, `userId`, `resourceId`)
  only narrow within it, so another organization's ids match nothing — an
  empty page, not a refusal. Rows filed under no organization (invites,
  failed logins for unknown addresses, a customer's own actions) are in no
  admin's view; they are the operator's, in the database. Accepted cost: an
  admin cannot see in the log that an invite went out. Phase 5's clients
  page shows "inbjudan ej accepterad" from a boolean instead — **per
  customer record, not per login** (see phase 4: a per-login flag would tell
  seller B that an address it just added is another seller's active
  customer).
- **Customers never see a DRAFT** (owner's decision). The rule is a `NOT`
  condition, not `status: { not: 'DRAFT' }`: the portal list spreads the
  query string's `status` over its scope, and a `status` key there would
  have replaced the rule — `?status=DRAFT` would have brought the drafts
  back. A draft answers 404 exactly like an id that never existed.
- **The isolation suite, part 2**, reads each aggregate as organization B,
  lets A issue, overdue and get paid for invoices, and reads it again: B's
  answer must be deep-equal, and A's must have moved (or the test measured
  nothing). It also checks that every row in B's answer is B's. Each scoping
  condition was removed in turn — the five dashboard queries, the four
  report queries, the SIE header, the audit filter, the draft rule both
  ways, and the forbidden "my organization's rows *or* my staff's" audit
  filter — and each removal failed at least one test. The first run of that
  exercise let the unscoped overdue sum through: A's activity had no overdue
  invoice. It has one now.
- **A coverage guard.** `registeredRoutes()` moved from the OpenAPI test to
  `tests/helpers.ts`, and the isolation suite asserts that every registered
  route is in one of its tables, covered by a named test, or listed with a
  written reason it holds no tenant data (health, auth on the caller's own
  session, docs, the deliberately cross-tenant Stripe webhook). A new route
  fails CI until it has a cross-tenant test or a reason a reviewer can
  judge. A second test fails on an entry that names no real route.
- **Found while doing it:** the backend typecheck covers `src/` only, so
  "the compiler finds every caller" of a changed signature is true for the
  application, not for the tests. The test callers of the changed services
  were found with grep. A typechecked test config is worth adding on its
  own branch.
- **Security checkpoint** (security-auditor on the phase-3 diff, Snyk being
  blocked). No cross-tenant read, no draft leak, no injectable SQL. Fixed:
  - *SIE line injection.* `#FNAMN` now carries the organization's name, and
    the SIE writer escaped only quotes: a CR/LF in the name could append a
    balanced, made-up verification that the importer would book. The writer
    now turns every control character into a space (SIE allows none in a
    field), and the organization schema refuses them in the name and the
    address — the same text goes onto invoices and, in phase 4, into email.
    Only the operator can set a name today; company settings would have
    made it reachable.
  - *Two payment links at once.* Both requests read the same stored link,
    both stored their own, and the loser's link was expired by no one —
    payable for 24 hours. The attach is now a compare-and-swap on the link
    that was read; the loser expires its own session and answers 422, and
    only the winner expires the link it replaced. Older than this branch.
  - *The guard now covers customer routes.* Each id route says whether a
    customer's token reaches it, a test checks that claim against the
    running app (403 vs 404), and every customer route automatically gets
    the other-seller test and the draft test.
  - *The credit-note link is a composite key* (migration
    `credit_note_same_organization`), like every other link between tenant
    rows. The code never crossed it; now the database refuses it too.
  - Accepted: the organization is read from the database when a token is
    issued, not on every request, so a staff member moved between
    organizations would keep the old one for up to 15 minutes. Nothing
    moves staff today; the route that does must revoke their sessions.
- **Round-6 review** (one medium, four low; fixed before phase 4):
  - *A failed Stripe expiry is no longer silent.* `expireCheckoutSession`
    reports `expired` / `paid` / `failed` (Stripe expires only an open
    session, so a refusal is checked against the session's status). A
    failure writes `PAYMENT_LINK_EXPIRE_FAILED` (resource `CheckoutSession`,
    the session id, under the organization) and goes to the error log and
    Sentry, so the link can be expired by hand. If the replaced link was paid
    in the gap — Stripe says `paid`, or the webhook already marked the
    invoice — the new link is expired and the request answers 422. Deferred
    to wave 2 (Payments v2): a BullMQ job that retries a failed expiry.
  - *The compare-and-swap also compares the amount:* the late fee and
    reminder fee read at the start are in the WHERE, so a fee committed in
    between makes the store lose (422, try again) instead of storing a link
    for less than is owed.
  - *The guard checks every route for customers,* not only id routes: each
    table entry carries a required `customer` flag, checked against the app,
    and every customer route without an id gets a generated test (another
    seller's business and a draft leave its answer unchanged).
  - The index under the new composite key (`creditsInvoiceId,
    organizationId`) goes into phase 4's migration; the applied migration is
    not edited. Its rollback and lock are in docs/deployment.md.
  - *A sole trader cannot be a tenant.* An enskild firma's number is the
    owner's personnummer, and the organisationsnummer check requires a third
    digit ≥ 2, so it is refused. Allowing it later must follow ADR 58's rules
    for personnummer (stored keyed-hashed for lookup, never logged or shown).

**Phase 4 — the seller comes from the organization:**

- **`env.COMPANY_*` is gone.** One seller for every tenant was wrong for all
  but one of them. Removed from `env.ts`, `.env.example` and the docs.
- **An issued invoice keeps the seller it was issued with.** Seven nullable
  `seller*` columns on `Invoice` (name, organisationsnummer, VAT number,
  address, email, bankgiro, F-skatt). `markSent` and `createCreditNote`
  copy them from the organization inside the issuing transaction — for
  `markSent` in the same UPDATE as the status. A CHECK
  (`Invoice_seller_snapshot_when_issued`) makes an issued invoice without a
  seller impossible; a future code path that forgot the copy fails loudly.
  - *Why a copy and not "print the organization":* an issued invoice is a
    legal document. Printing the current details would rewrite last year's
    invoices the day the company moves — and they were regenerated on every
    download (ADR 38), so nothing else would preserve them. (Round 7 then
    archived the documents themselves, below.)
  - *Why columns, not a table:* exactly one seller per invoice, read with
    the invoice; a separate table would be a join with no second row.
  - *A credit note gets the seller as it is when IT is issued,* not the
    cancelled invoice's: it is a new document of its own date.
  - *Backfill:* every non-draft invoice from its organization. Before
    multi-tenancy that was the one placeholder organization, created from
    `env.ts`'s defaults — what the PDFs printed unless a deployment set
    `COMPANY_*` (docs/deployment.md says how to check first).
  - `sellerFor(invoice, organization)` picks: the snapshot once issued, the
    current organization for a draft (a preview, still editable). An issued
    invoice without a snapshot THROWS rather than falling back: printing
    today's details on an old invoice would be a silent forgery.
- **The PDF:** "Godkänd för F-skatt" only when the seller has it (stated
  wrongly, it tells the buyer not to withhold tax). The VAT number and the
  bankgiro block are left out when the seller has none. The terms say the
  real number of days, counted on the two printed dates. Dates print on
  Stockholm's calendar, not the server's (Render runs in UTC, so an invoice
  issued at 00:30 printed the day before).
- **Emails speak for the seller.** Subject, body and signature name it; the
  invite says who is inviting (the gap left open in phase 2's review). The
  name is the invoice's frozen one, so the email and the PDF agree;
  `Reply-To` is the organization's CURRENT email, because a reply is
  operational and last year's inbox may be gone. `From` stays `EMAIL_FROM`:
  a seller's own domain would fail SPF/DKIM. The cross-tenant email worker
  reads the seller from the invoice's own organization. A password reset
  concerns the login, which belongs to no seller, and names none.
- **`GET` / `PATCH /organization`,** ADMIN only, no id in the URL: the
  organization is the one in the token, so the route cannot be aimed at
  another tenant. The organisationsnummer is refused with a 400, not
  dropped silently: a different number is a different company, i.e. a new
  tenant. A VAT number is checked against the STORED organisationsnummer;
  `null` removes it, and the bankgiro. Create and update share one rule per
  field, so a line break refused at creation is refused by a PATCH too.
  Audited as `ORGANIZATION_UPDATED`, under the organization.
- **The SIE file is named by organisationsnummer** (`5591234561-2026.se`):
  an accountant importing several companies can tell them apart. Digits
  only, never the name — it lands in a `Content-Disposition` header.
- **`POST /clients/{id}/resend-invite`** — and a change to the plan. The
  plan said 422 once the login has a password. But seller B can add any
  address (identical 201) and resend at once: a 422 would tell B that the
  address is an active customer of another seller, the oracle the identical
  201 closed. **Owner's decision (2026-12-08): the same 202 always.** A
  pending login gets a fresh invite (which voids the previous link, as any
  invite does); an activated one gets "you are a customer of <seller>, log
  in as usual" again — no token, no password change; a staff login the same
  without the portal link. Provisioning and resending share one function for
  that choice, so they cannot drift. Both cases are audited identically,
  `INVITE_SENT` under no organization; so resends, like invites, are not in
  the admin's own audit view (accepted). The link goes to the login's own
  address, never the customer record's. At most 3 per customer record per
  hour, counted after the ownership check: counted on the bare id, seller B
  could use up seller A's resends without ever seeing the customer.
  - *Same leak, later:* phase 5's "inbjudan ej accepterad" marker and its
    resend button must be decided **per customer record** ("has this person
    logged in since this seller added them"), never from the login's
    `passwordSetAt`, which would show B at once that an address it just
    added was already active elsewhere.
- The index under the credit note's composite key
  (`creditsInvoiceId, organizationId`) is in this migration
  (`20261209090000_invoice_seller_snapshot`), as round 6 asked.

- **Security checkpoint (phase-4 audit: 0 critical, 1 high, 2 medium,
  4 low), fixed before the phase closed:**
  - *H1 — the invite's Reply-To could hand a seller a password link.* The
    invite carries a live set-password link; mail programs quote it in a
    reply; the Reply-To was the seller's own address. Seller B could add a
    pending login another seller shares, resend, and wait for "vem är
    ni?" — with the link quoted. Now the invite has NO Reply-To; the
    seller's name, organisationsnummer and email are in the text, with
    "do not forward or reply". Only emails without a credential get a
    Reply-To.
  - *M1 — a bankgiro could be switched and switched back with no trace of
    what changed.* `ORGANIZATION_UPDATED` now records each changed field,
    from → to, in a new `AuditLog.details` column (shown in the admin's
    audit view). A change of name, email or bankgiro is emailed to the
    PREVIOUS company address and every admin — the people who did not make
    it. Deferred to wave 2: re-authentication (TOTP step-up) for those
    fields, and a delay before a new bankgiro takes effect.
  - *M2 — a tenant now edits the name its emails go out under, from our
    domain.* Every email names the organisationsnummer beside the seller
    (a name can imitate another company; the number cannot), the name
    refuses invisible and direction-changing characters (L4: `\p{Cf}`,
    `\p{Zl}`, `\p{Zp}` as well as `\p{Cc}`), and a seller can make us send
    at most 200 customer emails a day (POST /clients and resend-invite,
    counted before anything is created). The owner then decided the name
    is operator-only altogether (round 7, below).
  - *L1 — resend makes the timing difference repeatable.* A pending login
    costs two database writes more than an activated one; resend gives 3
    samples an hour per record instead of one. Accepted for now: a few
    milliseconds under an email send's hundreds, and 3/hour. The fix the
    audit proposes — queue the email and answer before branching — is
    deferred to when customer emails move to the queue (wave 2).
  - *L2 — another seller's resends void a pending invite.* As any invite
    does (phase 2, accepted). With H1 fixed, the voiding link is no longer
    a way to obtain the new one.
  - *L3 — `INVITE_SENT` is recorded even when no link was issued.* Kept
    at the time; the owner changed it in round 7 (`LOGIN_REMINDER_SENT`,
    below). The row now carries the user agent too.
  - *Info items done:* a trigger (`invoice_seller_frozen`) makes an issued
    invoice's seller unchangeable in the database, not only absent from
    the code's writes; the portal shows the seller's name as the invoice
    does; the resend counter is a fixed window that refused tries do not
    extend, its Retry-After is the real remaining time, and it fails closed.
    *Left:* a seller that removes its VAT number can still issue invoices
    with VAT (a mervärdesskattelagen question, not a security one — wave 3);
    the demo seed's back-dating `transaction.updateMany` is phase 6's
    (*done, see phase 6*).

**Round 7 — review of phase 4 (1 high, 2 medium, 7 low; three owner decisions):**

- **No email a seller can trigger bypasses the limits (high).** Every
  email a tenant can cause goes out from our verified domain; one way
  around the caps is one way to get the account suspended for every tenant.
  - *Change notices:* the one to the PREVIOUS company address carries no
    text an admin chose — the organisationsnummer, the NAMES of the fields
    that changed, and what to do. That address was itself picked by an
    admin; "change the email to a stranger's, change it again" otherwise
    mails the stranger the admin's words. The values, from → to, go only to
    the organization's admins. At most 5 notices per organization a day;
    beyond that the change is still saved and audited, and the skipped
    notice is logged at error level (and sent to Sentry).
  - *Reminders:* at most one per invoice per 24 hours, enforced in the
    WHERE of the write (`reminderSentAt` older than a day), so two clicks
    at once cannot both send; 429 with the time left. Each reminder counts
    toward the 200 customer emails a day.
  - *Invoice emails* were first left uncounted (month-end billing); the
    round-7 security audit showed why that was wrong, and they now have
    budgets of their own — below.
- **The company name is operator-only (owner).** Every email we send for a
  seller carries it, from our domain; a tenant able to rename itself
  "Skatteverket" could phish in our name. `PATCH /organization` refuses
  `name` with a 400, like the organisationsnummer. The operator renames on
  request with `bun run org:rename --org-number … --name …`, after checking
  the name is the company's; audited as `ORGANIZATION_CHANGED` (no acting
  user, details from → to), under the organization, so its admins see it.
  Names and addresses also refuse the blank-looking fillers that are
  letters to Unicode but print as nothing (U+115F, U+1160, U+3164, U+FFA0,
  U+2800).
- **`LOGIN_REMINDER_SENT` (owner).** A resend to an activated login, which
  issues no link, is no longer `INVITE_SENT`. `INVITE_SENT` now means
  exactly "a set-password link went out". Both stay under no organization.
- **An issued invoice never becomes a draft again** (low): the trigger
  (now `invoice_issued_frozen`, migration `20261210090000`) refuses
  `status` going back to `DRAFT`, the way around the seller freeze.
- **Rate counters are atomic** (low): one Lua script does INCR and sets
  the expiry when the key has none — a lost EXPIRE can no longer leave a
  counter that never resets, and an old one heals on its next use.
- **`PATCH /organization` is strict** (low): an unknown key is a 400, never
  a 200 for a change that did not happen. The bankgiro's last digit must
  be a valid Luhn check digit (create and update share the rule). The demo's
  `123-4567` fails it on purpose — nobody can pay it — so the demo seed
  writes it past the schema; no PATCH can set it.
- **A paid old link blocks new ones until the webhook lands** (low). When
  Stripe reports the replaced link paid, a per-invoice marker (30 minutes)
  answers every new request 422 "Betalningen registreras – försök igen om
  en stund." Once the webhook marks the invoice PAID, the precise "already
  paid" takes over; if the payment later fails, the marker lapses.
- **The audit's "from" is read under the update's row lock** (low):
  `SELECT … FOR UPDATE` in the same transaction as the UPDATE, so two
  concurrent PATCHes audit a chain, not two changes "from" the same value.
  The notice after the commit never throws (logged, Sentry).
- **DEMO_MODE: `PATCH /organization` answers 403** (low). The demo's
  company is shared by every visitor and its PDFs are public: one visitor's
  real bankgiro on them would take the next visitor's money. Phase 5 shows
  the settings page read-only in demo mode.

**Round 7 — an issued invoice never changes (owner's decision; migration
`20261210100000_issued_documents`):**

- **The buyer is frozen too.** `buyerName`, `buyerAddress`, `buyerEmail` on
  `Invoice`, copied from the customer by `markSent` (in the same UPDATE as
  the status and the seller) and by `createCreditNote` (the buyer as it is
  when the credit note is issued). Backfilled for every issued invoice from
  its customer, joined on the composite key; a CHECK
  (`Invoice_buyer_snapshot_when_issued`) requires name and email once
  issued; the freeze trigger covers the three columns. A customer has no
  organisationsnummer or VAT number in the model yet; when one is added
  (EU/Peppol, wave 4) it joins the snapshot. `buyerFor` mirrors `sellerFor`:
  snapshot once issued, the current customer on a draft, a throw — never a
  fallback — for an issued invoice without one.
- **The document is archived.** A new table, `IssuedDocument`
  (organizationId, invoiceId, sha256, pdf `bytea`, createdAt), holds the
  exact PDF of every issued invoice and credit note. It is rendered once,
  when the document is issued — after the issuing transaction commits;
  rendering inside it would hold the invoice row's lock for the length of a
  render — and every download serves the stored bytes, to admin and
  customer alike. Drafts render live, as before; ownership and draft rules
  are unchanged (the archive is reached only after `getInvoiceForCaller`).
  - *Why bytes and not only snapshots:* the snapshots freeze the data, but
    the file is also the template, the fonts, the renderer's version and
    the layout code. A fix to the template a year from now must not change
    what a customer already holds — and an auditor comparing the
    customer's copy with ours must find the same file. ADR 38's "render on
    request" stays for drafts.
  - *What the archived file shows:* the document **as issued**. Payment,
    interest, a reminder fee and a later credit note are not part of what
    the customer received, so the archive is rendered from the invoice with
    those left out: no "BETALD", no fees, no "KREDITERAD GENOM". This is a
    visible change — before, a download of a paid invoice said BETALD. The
    portal and the invoice's JSON show the state; the PDF is the original.
  - *Tenant table, by the checklist:* `organizationId` NOT NULL; composite
    FK `(invoiceId, organizationId)` → `Invoice(id, organizationId)`, ON
    DELETE/UPDATE RESTRICT (an invoice with a stored document cannot be
    deleted — only drafts are deleted, and they have none); unique
    `(invoiceId, organizationId)`, one document per invoice; index
    `(organizationId, createdAt)`; RLS on; deleted first in
    `wipeEverything` and the tests' cleanup; rows in the isolation suite
    (scoped read, composite-key refusal).
  - *Append-only, four ways:* the repository has a read and an insert and
    nothing else, and a test greps `src/` for any update or delete of the
    table (Prisma or SQL) — the demo's nightly wipe is the one allowed
    line; triggers refuse every UPDATE, and every DELETE or TRUNCATE not
    inside a declared wipe (security audit, below); a CHECK makes the
    stored hash the database's own `sha256(pdf)`; and a `DOCUMENT_ARCHIVED`
    audit row keeps that hash outside the archive. On every read the hash
    is computed again: a mismatch is a 500 and an alert, never a different
    file served as the original.
  - *Race-safe:* the insert is ON CONFLICT DO NOTHING and everyone reads
    back the kept row, so two first downloads at once store one document
    and serve it to both.
  - *When archiving at issue fails* (render, database): the send or credit
    note still succeeds — it is committed, numbered and audited — and the
    failure is logged and sent to Sentry. The document is then archived on
    its first download, from the same frozen data.
  - *Invoices issued before this migration* have no stored document. They
    are archived on their first download, rendered from their snapshots
    (seller since `20261209090000`, buyer backfilled here) as issued — the
    best reconstruction there is; from then on that file is the document.
  - *The demo seed* dates its credit notes in the past through
    `issueCreditNote`'s `issuedAt` (a parameter no route passes), instead
    of re-dating the row after issue, so the archived file and the row
    carry the same date.
  - *Size:* about 4.5 kB a document (measured: 4.4 kB on average over the
    test data). A hundred thousand documents are under 500 MB — no object
    storage needed at this scale; a move to it later is a copy plus a
    column, not a redesign.

**Security checkpoint (round-7 audit: 0 critical, 0 high, 1 medium, 4 low,
4 info), fixed before the round closed** (migration
`20261210110000_issued_documents_guarded`):

- *M1 — sending an invoice was an uncounted email, opening with text the
  seller typed.* "Add a stranger as a customer, give it a name that reads
  like a message, create and send invoices in a loop" mailed the stranger
  from our domain as fast as the request limit allowed — the flood the
  reminder gap had just closed, at a higher rate. Now each send is counted
  BEFORE the invoice is issued, on two budgets of its own: 20 a day per
  customer (checked first, so a flood at one address cannot use up the
  seller's day) and 1,000 a day per organization (month-end billing of
  hundreds of customers fits). Over either: 429, nothing issued. And a
  customer's name and address follow the company's rule — one readable
  line (`validators/text.ts`, shared): they open every email and are
  frozen onto documents. The overdue notice stays uncounted: one per
  invoice, ever, so bounded by these.
- *L2 — a spent notice budget silenced the admins too.* After five
  notified changes in a day, the sixth bankgiro change told no one; a
  Redis error did the same. Now the admins are always told — their
  accounts are made by the operator, so they are no one's stranger — and
  the budget counts only the notice to the previous company address. The
  two halves fail separately.
- *L3 — the archive refused UPDATE only.* DELETE then INSERT of a forged
  file with its own matching hash, or TRUNCATE, went through. Now both are
  refused unless the transaction declares a wipe (`SET LOCAL
  fakturly.archive_wipe = 'on'` — the demo's nightly reset and the tests'
  cleanup); an insert is refused for a draft; and the hash is recorded in
  the audit log (`DOCUMENT_ARCHIVED`, written by the insert that won).
  Against someone with the database password the flag is no barrier — the
  audit row is the record they would also have to rewrite.
- *L4 — the invisible-character list missed six characters* (U+034F,
  U+17B4/5, U+180B, U+FE0F, U+E0100). The hand-kept list is replaced by
  Unicode's `Default_Ignorable_Code_Point` property, plus U+2800.
- *L5 — an invoice the renderer cannot draw was issued anyway,* with no
  stored document and a 500 on every download. Reproduced: 40 lines of
  500 characters crash react-pdf's line table (`unsupported number` in
  pdfkit's `clipBorderTop`); 30 render. A send now renders the invoice
  first and refuses with 422 ("dela upp den på flera fakturor") before
  anything is issued or counted; a draft's preview answers the same 422
  instead of a 500. *(Round 8 found the real cause — not the line table
  but the footer's page numbers — and fixed it; see below.)*
- *Info done:* the daily caps' Retry-After is the time to UTC midnight,
  when the day's key changes (it was the key's two-day TTL); adding an
  existing login is audited `LOGIN_REMINDER_SENT`, so the record of what
  was emailed is complete; the freeze trigger now covers everything an
  issued document is made of — organization, customer, number, kind,
  currency, totals, dates, what it credits; in DEMO_MODE every PDF says
  "DEMO – INTE EN RIKTIG FAKTURA. BETALA INTE.", since line texts and
  addresses are free text the next visitor downloads.
- *Left at the time:* `InvoiceItem` rows of an issued invoice were not
  frozen in the database. Round 8 froze them (below).

**Round 8 — review of round 7 (3 medium, 5 low; one owner decision):**

- **The "40 long lines" crash was the page numbers, not the table.**
  Reproduced outside the app and narrowed down: 30 lines of 500 characters
  render, 40 throw (`unsupported number: -8.26e+21` from pdfkit) — and so
  do 300 lines of 50 characters, which never wrap at all. The trigger is
  the page count: react-pdf's default engine lays a document out once,
  then a second time, page by page, if the tree holds any `render` prop,
  and from the 11th page on that second pass produces garbage coordinates.
  A `render` returning a constant string crashes the same way; the same
  template with a static footer renders 200 lines of 500 characters (42
  pages). `wrap={false}` on the rows only mattered because unsplittable
  rows reach page 11 sooner. So the review's diagnosis ("rows mishandled at
  page breaks") was half right, and its fix alone would have moved the
  limit, not removed it.
  - **Owner's decision (pop-up, 2026-12-09): drop "Sida X av Y".** The
    footer repeats the document's kind and number ("Faktura 2026-0007") on
    every page instead — static text, so a loose page still says where it
    belongs, and no second pass. Rejected: react-pdf's opt-in
    `experimentalPagination` engine (renders all of it, page numbers
    intact, but labelled experimental, and a minor update could change the
    layout of new documents); stamping page numbers afterwards with
    pdf-lib (a second library and a re-save of every PDF). Page numbers
    can return when react-pdf's next major makes the new engine the
    default.
  - The layout changes the review asked for are in too, on their own
    merits: a line under 120 characters stays whole on one page, a longer
    one may split (kept whole, a 500-character line left up to a third of
    a page empty); the table head needs room for its first row
    (`minPresenceAhead`), and the totals stay whole and start where the
    payment block fits after them.
  - Pinned: invoices of 40 and of 200 lines of 500 characters (200 is the
    validator's maximum) are previewed, sent, archived and served, and every
    page names the document; a test greps the template for any `render`
    prop, which is what brings the crash back. The printability check stays
    as a last-resort guard (its test now forces a renderer failure).
- **A failed lazy archive is a Swedish 500, not a bare one.** An issued
  document with no archived copy (archiving at issue failed, or it predates
  the archive) that cannot be rendered on download answers 500
  `DOCUMENT_UNAVAILABLE`, "Fakturans PDF kan inte visas just nu. Felet har
  rapporterats till Fakturly – försök igen senare." Not a 422: nothing the
  caller can edit fixes an issued document. The renderer's error goes to
  the log and Sentry, never into the response. Every other failure on that
  path (a hash that no longer matches, the database) stays the generic 500.
- **Every archived document has its witness.** `DOCUMENT_ARCHIVED` holds
  the hash outside the archive, and the audit write never fails a request
  (by design), so it could go missing. Now every download of an issued
  document checks for it (one read on a new index, `AuditLog(resourceId,
  action)`) and writes it if absent — **after** the bytes are verified
  against their hash, so a tampered file never gets a witness. Exactly one
  row, however many downloads race: the check and the insert run under a
  transaction-scoped advisory lock (`createAuditEntryOnce`), in a
  transaction of their own, never the business one. A witness missing on a
  document stored more than a minute ago is also reported (error log,
  Sentry): either the write failed then, or the row was removed. Younger
  than that, it is the call that stored the document, about to write it.
  *Accepted:* a witness written late records the hash of what is stored
  NOW. Someone able to delete audit rows and swap a document with its own
  matching hash could get the forgery witnessed by the next download — but
  they could as well have inserted the witness themselves; the defence
  against them is the database's access control, not this row. The row's
  `createdAt` against the document's shows that it was late.
- **The lines of an issued invoice are frozen in the database** (migration
  `20261211090000_invoice_items_frozen`). UPDATE and DELETE of a line whose
  invoice is not a DRAFT are refused, as is moving a draft's line onto an
  issued invoice, and TRUNCATE always — unless the transaction declares a
  wipe with the archive's flag (`fakturly.archive_wipe`: the demo's nightly
  reset, the tests' cleanup). INSERT stays allowed: `createCreditNote`
  issues the credit note together with its lines, in one transaction; what
  an issued invoice charges is frozen anyway (totals in
  `invoice_issued_frozen`, the document in the archive). A line whose
  invoice is already gone passes — that is a draft's delete cascading; an
  issued invoice is held by its ledger rows and its archived document
  (ON DELETE RESTRICT).
- **One admin's failed change notice silences no one else.** Each admin's
  notice has its own `try`; every admin address is known before the first
  send, so a failed send to an admin still keeps that address from getting
  the stranger's version. Before, a mail error on the first admin skipped
  the others and the previous address.
- **Accepted, and recorded:**
  - *Send budgets are spent before the work.* The daily caps are counted
    before an invoice is issued or an email built, so a send that then
    fails has cost one unit of the day's budget. Counting after would let
    a burst of concurrent requests all pass the check before any of them
    is counted.
  - *The previous-address notice can reach an address an admin chose*, at
    most 5 times a day per organization, with no text an admin typed (only
    the organisationsnummer, the names of the changed fields and what to
    do). Telling the old address is the point of the notice; the budget
    and the fixed text are what keep it from being a way to mail strangers.
  - *The archive is written right after the issuing commit*, not inside
    it (a render would hold the invoice row's lock). A crash between the
    two leaves an issued invoice with no stored document; the first
    download archives it from the same frozen data, and the witness check
    above covers the audit row.

**Phase 5 — the frontend (built 2026-12-10):**

- **"Företagsinställningar"** (`/settings`, admin only). Name and
  organisationsnummer are shown, not edited ("Kontakta Fakturly för att
  ändra företagsnamnet"). The form sends only the fields the admin changed —
  a PATCH, not a PUT — so an unchanged bankgiro never sets off the change
  notice; an emptied VAT number or bankgiro goes as `null`. The API's
  Swedish messages are shown as they come: a field's under that field
  (the bankgiro's check digit), anything else whole (403, 429, an unknown
  field). The page does not validate on its own — one rule, the API's.
- **Read-only in the demo**, from the same signal the login page already
  uses: `GET /demo` exists only under DEMO_MODE. While that answer is
  pending the form is disabled too; if the look-up fails outright the form
  stays editable and the API's 403 is the guard. No new flag to keep in
  sync. The sidebar's "Demodata. Återställs varje natt" is now shown only
  in the demo — with real tenants, a real admin must never read that.
- **The organization's name in the sidebar**, from `GET /organization`,
  one cached query shared with the settings page and the new-invoice form
  (a save updates all three).
- **"Inbjudan ej accepterad" and "Skicka inbjudan igen"**, per customer
  record, as phase 4 required. New column `Client.firstSignInAt` (migration
  `20261211110000_client_first_sign_in`): `login()` sets it on every
  record of that login that has none yet. A record a seller adds later
  starts empty whatever the login has done before, so seller B sees "ej
  accepterad" for another seller's active customer exactly as for an
  address nobody has used. *(Corrected in round 9: that hides the login's
  HISTORY, not its later activity. The next sign-in, for whichever seller,
  sets the date on B's record too, so B's marker clears even if the person
  never used B's portal. An accepted risk; see round 9 below.)* Admins get a
  boolean `inviteAccepted`, not the
  date; it is absent from the 201, from a customer's own view and from
  `/clients/me`. Backfilled from the audit log (the first `LOGIN_SUCCESS`
  at or after the record was created). The demo's showcase customer is
  seeded as signed in.
  - *Decided:* a **sign-in** counts, a token refresh does not — the marker
    says "has signed in since this seller added them". Someone with a
    30-day session who never signs in again keeps the marker; the resend
    then sends "log in as usual", which is harmless. Counting refreshes
    would put a write on every refresh and flip B's marker within minutes
    for a person already active elsewhere — a clearer signal of the very
    thing the per-record rule hides.
  - *Never fails a login:* a failed marker write is logged and sent to
    Sentry; the person has proved who they are, and the next sign-in sets
    it.
- **The status beside every invoice PDF.** The archived PDF shows the
  invoice as it was sent — no "Betald", no fees, no credit note. Next to
  the PDF button (one page, both roles) the current status is written out:
  "Betald 2026-11-20", "Krediterad (2026-0009) – inget att betala", "Att
  betala 1 250,00 SEK senast …", "Förfallen – att betala nu 1 322,00 SEK"
  with a warning when interest or fees were added after sending. The
  button's `aria-describedby` points at it, so a screen reader hears the
  status before the file opens. Amounts are the API's formatted strings;
  the frontend does no money arithmetic.
- **The new-invoice form's default due date** is today plus the company's
  payment terms (30 until they load), in the admin's own time zone — the
  old default used UTC and came out a day short between midnight and
  01:00/02:00 Swedish time. A date the admin picks stays theirs.
  *(Round 9: Stockholm's calendar, not the admin's zone — below.)*

**Round 9 — review of phase 5 (2 medium, 5 low; one owner decision):**

- **The settings form could undo another admin's change (medium).** It
  kept its draft from mount but diffed it against the LIVE organization
  query. After a refetch (a reconnect, another page mounting the query
  after its five-minute staleTime) every field someone else had changed
  differed from the draft, so the PATCH wrote the old value back, and the
  change notices announced a "change" nobody made. Now the form diffs
  against a **baseline**: the organization as it was when the form was
  filled, taken at mount and again from each save's response. The live
  query is only compared with it, through the same `changesBetween` rule,
  to show "Uppgifterna har ändrats sedan du öppnade sidan – ladda om sidan
  för att se dem". The form does not swap values under the admin's cursor.
  A save sends only this admin's edits, and its response (the whole row)
  becomes the new baseline, so the other admin's change then shows. Fields,
  not `updatedAt`, decide "changed": a change made and undone, or an
  operator's rename (the name is shown live, outside the form), leaves
  nothing stale in it. *Left as it is:* two admins editing the SAME field
  still means the last save wins. Refusing a stale save would need the
  baseline's `updatedAt` sent as a precondition (`If-Match`, 412), a
  change to the API; not needed for a form that a company's one or two
  admins use.
- **The cross-seller signal of `firstSignInAt` is an accepted risk (medium;
  owner, 2026-12-10).** `login()` marks every customer record of the login,
  so seller B's "inbjudan ej accepterad" clears when the person signs in for
  seller A. B then learns that the address has a Fakturly login that was
  used after the moment B added it. The behaviour is kept: the alternative,
  marking only the seller whose portal was used, needs a "which seller" on
  sign-in that the login flow does not have, and a customer sees every
  seller in one portal. Why it is accepted:
  - *Weak:* one bit, "used after T". It says nothing about which seller,
    how often, or what was bought. B's own "you are now a customer of B"
    email reached the person, who may well have signed in because of it.
  - *One-shot:* no route deletes a customer, and the same address cannot
    be added twice to one organization (unique per organization: a 409,
    and no new record). B cannot re-arm the marker to watch the address
    over time.
  - *Revisit* if a "delete customer" route is ever added. Delete and re-add
    would turn the one bit into a repeatable "was this address active
    since yesterday?".
- **The default due date is on Stockholm's calendar** (low), not the
  browser's: the invoice is Swedish, and the PDF already prints its dates
  in Stockholm time. Two steps: today's date in Stockholm
  (`toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' })`), then
  whole days added in UTC, which has no daylight-saving jumps. The tests
  use fixed instants (`2026-12-09T23:30:00Z` is already the 10th in
  Stockholm) and run each one with the process's `TZ` set to UTC, Los
  Angeles, Kiritimati (UTC+14) and Stockholm. Otherwise a version that
  forgot the zone would still pass on a machine that happens to be in
  Sweden, like this one.
- **A 500-character word with no spaces is broken, not clipped** (low).
  Added as one of the 200 lines in the render-and-send test. react-pdf
  hyphenates it at the column edge, so each broken line ends in a "-" that
  was not typed, and draws all 500 characters in order over about a dozen
  lines. Nothing is cut off. Worth knowing for a reference typed as one
  long string: the printed hyphens are layout, not part of it.
- **Found while doing it — the tests' PDF reader skipped pages.** The
  footer check ("every page names its document") failed about one run in
  ten: 8 of 9 pages. One page's text was missing entirely. `pdfText` cut
  each stream at the next `\r?\nendstream`, so a compressed stream whose
  last byte happened to be 0x0D lost that byte. Inflating then failed, and
  the page was skipped without a word. Which byte comes last depends on the
  content, here the test organization's random organisationsnummer. The
  reader now reads each stream by its dictionary's `/Length`, and a test
  builds a stream that ends in 0x0D (it failed before the fix). The
  application was never affected; only the tests' reading of its PDFs.
- **The freeze triggers rely on RLS not applying to the app** (low). They
  are SECURITY INVOKER, so a look-up inside them runs as the app's role.
  Two of them read `"Invoice"`, with opposite failure modes. If RLS ever hid
  invoices from that role, `invoice_item_frozen`'s `EXISTS` would find no
  issued invoice and **allow** every line change (fails open), and
  `issued_document_of_issued_invoice`'s `NOT EXISTS` would refuse every
  archive (fails closed). `invoice_issued_frozen`, which the review also
  named, reads no other row: it compares the row's own OLD and NEW, which
  RLS does not filter. Today the app's role bypasses RLS (`postgres` with
  BYPASSRLS on Supabase, the table owner elsewhere; ADR 54). Two changes
  would break that: `FORCE ROW LEVEL SECURITY`, which binds even the
  owner, or the per-tenant RLS this ADR keeps as future hardening. A test
  now asks Postgres directly: `row_security_active('"Invoice"')` must be
  false for the app's role. In a scratch transaction it was shown to be
  true for a role without the bypass, which then saw 0 of 22 invoices.
  Anyone adding per-tenant RLS must make these triggers SECURITY DEFINER,
  owned by a role that bypasses it, and keep `SET search_path = ''`.
- **The sign-in marker cannot stall a login indefinitely** (low).
  `markSignedIn` is awaited inside `login()`. It is one UPDATE through the
  app's pool, so Postgres's `statement_timeout` of 15 s (ADR 51) cancels it,
  including time spent waiting for a row lock. Getting a pooled connection
  is bounded separately, at 5 s. The catch around it turns a timeout into a
  logged miss, not a failed login. No new timeout was needed. A test now
  asks the app's own client for `SHOW statement_timeout` (`15s`), so a pool
  built without the setting fails CI.

**Phase 6 — two demo companies, the wipe guard, and a ledger born with its dates:**

- **Two companies.** Fakturly Demo AB (eight months of history, every kind
  of outcome) and Bergström Konsult AB (`559214-8067`, a shorter story; its
  bankgiro `765-4321` fails the check digit on purpose, like the first
  company's, so no demo PDF shows a payable account). `seedOrganization(…)`
  builds one company — itself, its admin, its customers, its story — and
  runs for each. Each has its own series from 0001. Nordström Bygg AB buys
  from both: one login, a customer record with each seller. A third demo
  login, the second company's admin, shows the point of the whole ADR — two
  admins, each seeing only their own company. The demo buttons name the
  company (`Som administratör – Bergström Konsult AB`): two buttons both
  called "Som administratör" could not be told apart, by a visitor or a
  screen reader. The customer portal gained a "Från" column for the same
  reason the numbers needed it: both series start at 0001.
- **The overdue job decides the order.** `runOverdueCheck` is deliberately
  cross-tenant. The first company's story runs it on past dates (interest
  before a reminder; late payments), so that company is seeded first, while
  the second does not yet exist, and the second's story never runs it in
  the past. The seed checks that before it deletes anything (an empty demo
  at 03:00 is worse than an error). One final `runOverdueCheck(now)` after
  both companies. *Rejected:* an organization parameter on the job, used by
  the seed alone — a cross-tenant job with a tenant filter only a demo needs.
- **The ledger is born with its dates.** The seed used to create ledger rows
  dated today and move them with `transaction.updateMany` (five places).
  Now the functions that write ledger rows take the moment as a parameter
  that defaults to now and that no route passes: `markSent`/`sendInvoice`
  (`sentAt`), `markPaid` (`paidAt`), `createCreditNote` (`issuedAt`, on the
  credit note and its three rows), `chargeReminderFee` (its `sentAt`), and
  the overdue job (its `now`). The seed passes the story's date. A plain
  `Date` parameter, like `issueCreditNote`'s and the overdue job's: an
  injected clock object would be more machinery for one caller. A grep test
  (`tests/unit/append-only.test.ts`) fails if `src/` holds any update,
  upsert or delete of `Transaction` or `AuditLog`, through Prisma or raw
  SQL; the only lines allowed are the demo wipe's two deletes, and a second
  test proves each pattern bites. *Changed on the way:* the interest the
  final run accrues is dated today, when the job computed it (its text
  names the days late), not back-dated to the day after the due date. That
  is what a system switched on today would show, and the SIE export books
  interest on that date.
- **The wipe guard.** *(Round 10: now on by default everywhere, with an
  opt-out outside production only — see below.)* In production (and when a
  test asks), the wipe first
  locks `"Organization"` in EXCLUSIVE mode, counts organizations whose
  orgNumber is not one the demo seeds, and refuses, deleting nothing, if
  there is one. The lock closes the gap between that check and the delete:
  reads go on, but an `org:create` waits until the wipe commits. The error
  gives a count, never the numbers: an organisationsnummer can be a sole
  trader's personnummer. Off outside production, so a developer can reset a
  database that has test companies in it *(round 10: no longer — that
  default is what let a local `seed:demo` wipe a shared database)*. *Limit:* the guard trusts the
  orgNumber; a real tenant must still never live on a `DEMO_MODE`
  deployment. To run the check inside the wipe, the wipe is now an
  interactive transaction (60 s timeout) instead of an array of queries; it
  still declares itself with `SET LOCAL fakturly.archive_wipe`, and a test
  shows the permission ends with it (after a reseed, deleting an archived
  document or editing an issued line is refused again).
- **A miscount fixed:** the summary's `overdue` counted only invoices the
  final run newly marked, so the reminded invoice (overdue since the
  reminder) was missing. It is now counted from the table, per company.
- `demo-seed.test.ts` checks per company: its series, counts and seller on
  every archived PDF; every ledger row dated by what it records; no
  past-dated run in the second company; the guard refusing a stranger and
  letting the demo through; idempotency.

**Round 10 — review of phase 6 (1 medium, 6 low; owner decisions 2026-12-17:
keep the "Från" column, the final run's interest dated today, the overdue
count):**

- **The wipe guard is the default everywhere (medium).** It was on in
  production only, and `NODE_ENV` defaults to development: a
  `bun run seed:demo` pointed at a shared or real database (it has been run
  against Supabase before) wiped every company without a word. Now the wipe
  refuses any organization the demo did not seed, in every environment,
  unless told otherwise — and only outside production can it be:
  `ALLOW_WIPE_UNKNOWN_ORGS=1` (a developer's database of test companies) or
  the option `allowUnknownOrganizations` (the demo-seed test, on a database
  other test files share). `env.ts` refuses to start in production with the
  flag set, and the rule itself ignores both there. The rules live in
  `src/demo/guard.ts`, with no imports, so `org:create` and a unit test read
  them without loading the seed. Tested: `resetDemoData(now)` with no
  options refuses a stranger; the reviewer's mutant (the old default) fails
  two tests.
- **The lock is tested (low).** A second connection holds a company's
  INSERT open; the wipe starts; the test asks `pg_stat_activity` whether
  the wipe is waiting on a lock with `LOCK TABLE "Organization"` — which
  only the lock makes it do. Then the insert commits, and the waiting wipe
  counts the company and refuses. The race itself (a commit in the
  milliseconds between count and delete) is not hit on purpose: the test
  proves the wipe cannot be in that gap at all. Without the lock the wipe
  never waits, so the reviewer's mutant now fails.
- **Accepted: the lock can end in a deadlock error.** A request that holds
  a row lock the wipe will need, and then waits for `"Organization"` (any
  insert whose foreign key points at an organization does), deadlocks with
  the wipe; PostgreSQL ends one of them with an error. Either way the
  failure is loud — a 500 for one request, or a failed 03:00 reset that
  runs again the next night — and it needs a request in the very second of
  the reset.
- **`org:create` refuses the demo's numbers (low)**, after the schema has
  normalised them: an organization the operator creates is real, and with
  a demo number it would count as demo and be wiped. Found on the way:
  `org:create` and `org:rename` never exited — the organization service
  opens Redis at import and only Prisma was closed. Both now close both.
- **The append-only scan reads whole files (low)**, in `src/` and
  `prisma/*.ts`, so a call or SQL split over lines is caught. Comments are
  blanked at the places the TypeScript parser says are comments — a regex
  cannot tell `//` in a comment from `//` in a URL. *Rejected:* the
  compiler's printer with `removeComments`, which re-quotes strings: `'…
  "Transaction"'` came out as `"… \"Transaction\""` and the SQL pattern
  silently stopped matching — the self-check caught it.
- **Settings (low):** tests that a failed save keeps both the baseline and
  the draft (the retry sends the same change), and that the stale note
  clears when the live data returns to the baseline.
- **Due-date tests (low):** each zone switch is now proved (the offset of a
  fixed instant must be the zone's) — and it does take effect in Vitest's
  worker. The proof exposed a subtler gap: the function's formatter is
  built once, at module load, so switching zones afterwards was too late,
  and a mutant without `timeZone` survived on a machine in Stockholm. Each
  zone now loads the module afresh, as a browser there would. The date is
  read with `formatToParts`, by part type, not by splitting sv-SE's text.
- **Checked, not a problem:** the live demo's data sits in the placeholder
  organization from phase 1, which `tenant_scoped_data` renumbered to
  `559123-4561` — the demo's own — so the guard lets the nightly reset
  through after the deploy. The other side of it: a real deployment
  migrated from before tenancy carries that number too, so the guard would
  take it for the demo, and its invoices print it. `docs/deployment.md` now
  says to set the real number before deploying.

**Ready to deploy as one release:** phases 1–6 are done. The tenancy
migrations and the deployment steps are in `docs/deployment.md`. No deploy
happened between phases.

**Checklist for every future tenant table** (each one, every time):
`organizationId` NOT NULL · composite foreign key to its tenant parent ·
index leading with `organizationId` · RLS line in the migration (ADR 54;
the app's role must stay outside it — the freeze triggers' look-ups into
`"Invoice"` assume so, see round 9) ·
`cleanupOrganizations` (tests) and `wipeEverything` (demo) updated · a row in
the cross-tenant isolation suite.

---

## 57. TOTP is hand-rolled on the RFC vectors; secrets we must read back are sealed with AES-256-GCM

**Context:** wave 2 adds two-factor login for admins (TOTP), and later
Fortnox OAuth tokens arrive. Unlike passwords and refresh tokens these must
be *read back*, so they cannot be hashed — they must be encrypted, with the
key outside the database.

**Decision (`lib/totp.ts`):**

- RFC 6238 TOTP on `node:crypto`: HMAC-SHA1, 6 digits, 30-second steps.
  Every SHA1 vector from RFC 4226 App. D and RFC 6238 App. B is a test. The
  SHA256/512 rows were generated with longer seeds than the text says
  (erratum 2866), so only SHA1 is implemented.
- `verifyTotp` accepts ±1 step (at most 2), compares **every** candidate
  with `timingSafeEqual` (no early exit), and records the **highest**
  matching step. A real collision is pinned in the tests: steps 59061240
  and 59061241 both give `963181` under the RFC secret, so recording the
  lower step would accept that code twice.
- A step at or below `lastUsedStep` is `REPLAY`. The caller stores the step
  with a **conditional** update (`WHERE lastUsedStep IS NULL OR
  lastUsedStep < step`); a plain read → verify → write lets two parallel
  submissions of one code both succeed.

**Decision (`lib/secretBox.ts`):**

- `v1:<iv>:<ciphertext>:<tag>`, base64url. The key id comes first, so keys
  rotate: add `v2`, make it current, `needsReseal()` finds the old rows,
  drop `v1` when none are left.
- AAD is a **required**, non-empty argument (`totp-secret:user:<id>`), so a
  sealed value copied into another row fails to open. It should also carry
  an enrolment counter: otherwise an old secret restored from a backup
  into the same row still opens.
- Keys are 32-byte base64 strings from config, held as `KeyObject`s in a
  closure — never a property, never in an error message (an id that fails
  validation is not quoted, because a swapped env var puts the key there).

**Traps, measured — version matters:**

| Trap | Bun 1.3.14 | Bun 1.4.4 | Guard |
|---|---|---|---|
| A 4-byte prefix of the real tag decrypts without `authTagLength` | **yes** | rejected | `authTagLength: 16` **and** an exact 16-byte check |
| `decipher.update()` returns plaintext before `final()` authenticates | yes | yes | nothing is returned before `final()` |
| `Buffer.from(garbage, 'base64')` never throws | yes | yes | decode → re-encode must give the input back |
| A lone surrogate (`'\uD800'`) encodes to the same bytes as U+FFFD | yes | yes | strings must round-trip through UTF-8 |

The production image is `oven/bun:1.3-slim` while CI and local run 1.4 —
so the first guard is load-bearing in production.

**Amended 2026-12-17 — the image and CI are pinned to Bun 1.4.4.** The
first guard stays: it costs nothing, and it is what still holds if the pin
is ever rolled back to a 1.3 image.

**Why:** ~100 lines that every RFC vector checks, against a dependency
(`otplib`) whose defaults we would still have to audit and which is
stateless, so replay protection would be ours to write anyway. GCM ships in
both `node:crypto` and WebCrypto; a test decrypts our output with WebCrypto.

**Rejected:** `otplib`; hashing the TOTP secret (it must be used, not
compared); AES-CBC + HMAC (two primitives to compose correctly instead of
one AEAD); a KMS (no such service in a free-tier demo — envelope
encryption is the upgrade path, and the key-id format already allows it).

**Consequence:** wave 2 must rate-limit TOTP attempts (three valid codes
in 10⁶ is brute-forceable unthrottled), use the conditional update, put an
enrolment counter in the AAD, and run a re-seal job before removing a key.
Random 96-bit IVs allow 2³² seals per key (NIST SP 800-38D §8.3) — far
beyond our volume, and rotation resets the count.

---

## 58. Personnummer are normalised once and found by an HMAC, never stored as a hash

**Context:** BankID login (wave 2) returns a personnummer and must find the
user it belongs to. A personnummer is sensitive: dataskyddslagen 3 kap.
10 § allows processing without consent only when "klart motiverat med
hänsyn till … vikten av en säker identifiering". Secure login is that reason.

**Decision (`lib/personnummer.ts`):**

- Every written form is normalised to 12 digits. A 10-digit number's
  century comes from the separator and the **Stockholm calendar year**
  (folkbokföringslagen 18 §: '+' "det år en person fyller 100 år"), never
  from a UTC clock.
- Samordningsnummer (day + 60) are accepted with `birthDate: null` when
  Skatteverket issued them with month 00, day 00 or an impossible date —
  192 of its 4 088 published test samordningsnummer. A personnummer must
  carry a real date (all 43 895 test personnummer do). A network test
  parses both data sets.
- The stored lookup key is `HMAC-SHA256(pepper, 'fakturly:personnummer:v1:'
  + normalised)`, pepper ≥ 32 bytes, kept outside the database. A pinned
  test vector guards the format: changing it would silently orphan every
  stored key.
- Never logged (errors carry a reason code, never the digits). Digit 9 is
  never read as gender: a legal change of sex gives a **new** personnummer,
  so wave 2 needs an admin re-link path.

**Why:** there are only ~10⁸ personnummer, so `SHA-256(personnummer)` is
reversed completely by trying them all. An HMAC under a secret pepper
cannot be enumerated from a database dump alone. It is deterministic, so a
unique index works.

**Rejected:** plain SHA-256 (enumerable); Argon2 (a lookup needs a
deterministic key, and a slow hash over 10⁸ inputs is slowed, not stopped,
while every login pays the cost); storing the plaintext (a breach exposes
every customer's identity number); rejecting incomplete samordningsnummer
(locks out people Skatteverket has issued a number to).

**Consequence:** the pepper cannot be rotated from the keys alone — that
needs the plaintext (sealed with ADR 57) or a re-link. If the pepper leaks
**together with** the database, the protection is gone; its secrecy is the
whole design.

---

## 59. Two edges, built to their primary sources: the BgMax parser and the BankID mTLS client

**Context:** wave 2 turns uploaded Bankgirot files into payments and lets
people log in with BankID. Both are places where an outside format or
service meets money or identity. Each is a library built in wave 1 with no
database, and is wired up in wave 2.

**Decision — BgMax (`lib/bgmax.ts`):**

- Field positions come from Bankgirot's technical manual (October 2023).
  One test file is typed by hand, column by column, from the manual's
  tables, with a different non-zero value in every field. The builder and
  the parser share one reading of the manual, so this is the check that
  reading is right.
- **Strict where dirt changes meaning.** A tab is fatal (owner decision): it
  moves every later column, and Bankgirot's own example has one. Amounts
  must be exactly 18 digits, go through BigInt and must be at most
  `MAX_SAFE_INTEGER`, and deposit sums are computed in BigInt. Only SEK,
  and only layout `BGMAX` version `01` (a new version may move fields).
- **Lenient where it does not.** Identifiers and the deposit account are
  trimmed: the official examples break zero-fill. An unreadable account is
  a warning, because nothing uses it.
- **Never throws on content.** Errors have line numbers and Swedish
  messages. The parser stops after the first pass that finds errors
  (bytes, then lines, records, totals), so one fault is reported once.
  The byte pass runs in this order:
  1. `MAX_BYTES` (~16 MB), before anything reads the content;
  2. the encoding check, which may trial-decode the bytes as UTF-8 — at
     most `MAX_BYTES` of them, thanks to step 1;
  3. `MAX_LINES` (200 000), counted on the raw bytes before the text is split.

  Lines are never padded into copies: a 2 MiB upload of line endings once
  cost ~470 MB.
- **Cross-checks:**
  - each deposit equals payments minus deductions
  - the record counts, and the end-record totals (TK23 counts with TK22)
  - deposit serials are unique per bankgiro and year
  - every extra reference carries its payment's sender bankgiro and BGC serial
- **Reported, not refused** (owner decisions):
  - subtotals that do not add up (`subtotalsBalanced`)
  - a deposit dated after the file was written (`SUSPICIOUS_DATE`)
- **Not a key:** the BGC serial. Bankgirot's own example gives one serial to
  two payers. Wave 2 keys a payment on bankgiro, deposit serial and position
  instead (D9). All five official files carry test marker `P`, so the marker
  cannot recognise them.
- **Encoding:** the manual names none; the files are Latin-1. They are
  decoded with Buffer `latin1`, because `TextDecoder('iso-8859-1')` is
  windows-1252. UTF-8 and UTF-16 are refused.

**Decision — BankID (`lib/bankid.ts`, `lib/bankidCertificates.ts`):**

- RP API v6.0 over **mutual TLS with native `fetch`**:
  - The base URL is fixed per environment, looked up with `Object.hasOwn`
    (an environment named `constructor` must not find a prototype member
    and an undefined CA, which would mean the system store).
  - Only BankID's own TLS root for that environment is trusted. BankID:
    "use the issuer of the certificate as trusted root". The root is pinned
    as PEM text in `bankidCertificates.ts`, and **no config can change it**:
    there is no CA option. Its SHA-256 fingerprint is checked **by a test,
    not at runtime** — the test computes it from the PEM and compares it
    with a value written out in the test itself.
  - `redirect: 'error'`, so our certificate never follows a redirect.
  - A 10-second timeout (ADR 51).
  - The content type is exactly `application/json`: `; charset=utf-8` is a 415.
- **Configuration fails at boot**, not at the first login:
  - **The runtime:** `createFetchTransport` throws on Bun below 1.4.3
    (`assertSafeBunVersion`, bun#43684), so no live client can exist on a
    runtime that leaks its certificate. A pre-release of 1.4.3 counts as
    older, and a runtime that is not Bun at all is refused too: Node's
    `fetch` ignores the `tls` option.
  - The key is decrypted with `createPrivateKey`. A wrong passphrase
    otherwise surfaces later as a misleading `FailedToOpenSocket`.
  - `checkPrivateKey` confirms the key belongs to the certificate.
  - The certificate's validity dates are checked.
- **Answers:**
  - JSON is parsed only when the content type says so. Without a client
    certificate the answer is nginx's HTML 403.
  - Every body is checked with Zod.
  - `hintCode` and `errorCode` are open strings. BankID adds both "without
    prior notice", and unknown fields are dropped rather than fatal.
  - Errors never carry a response body; a schema failure names field paths.
- **Retrying:** only 503 `maintenance`, plus a `/collect` that got no answer.
  BankID says "Don't automatically retry" for 408 and 500.
- **QR codes:** the HMAC key is the secret's *text*. BankID's own worked
  example is pinned for 0, 1 and 2 seconds. The secret never leaves the
  server.
- **User messages:** BankID's RFA texts verbatim, except one typo in
  RFA15 (B) ("gitligt"). All 22 are pinned word for word by a table test.
  For RFA17 the (A)/(B) choice is ours, because no rule is published:
  (B) "couldn't read the QR code" in the QR flow, (A) on the same device.
  RFA15's texts name their device themselves — see the wave-2 note below.
- **The stub is a transport.** It gives the same statuses and bodies the
  live test server gave, so it runs through the same parsing as production:
  - 400 "No such order" after `/cancel` and after an order ends (not
    `failed/cancelled`)
  - `startFailed` after 30 s, but only while the order is still
    `outstandingTransaction`: once it has reported `userSign`, the user is
    in the app and time no longer fails it
  - Live tests (network-gated) pin those behaviours.

**Measured runtime behaviour (2026-12-07):**

| | Bun 1.3.14 | Bun 1.4.4 |
|---|---|---|
| mTLS to BankID's test server with `fetch` `tls` | works | works |
| Client certificate sent to a server that **fails** verification (bun#43684) | **yes** | no |
| `node:https` Agent ignores its TLS options (bun#23985 → #21643) | fixed since 1.3.7 | fixed |

**Why:**

- `fetch` with `tls` is Bun's documented mTLS path.
- Pinning BankID's roots means no public CA can vouch for `appapi2.bankid.com`.
- A stub at the transport level cannot drift from the parser it feeds.

**Rejected:**

- **BgMax:**
  - guessing tab stops
  - `TextDecoder('iso-8859-1')`
  - refusing whole files over one payer's unbalanced subtotals
  - using the BGC serial as an idempotency key
- **BankID:**
  - the system CA store
  - `node:https` with an Agent (broken before 1.3.7, and one more moving part)
  - a third-party BankID package holding our RP key (there is no official SDK)
  - a hintCode enum (it breaks on the next new code)
  - a stub written as a second client, which would drift

**Consequence — required before BankID goes live in wave 2:**

- **The API image (`oven/bun:1.3-slim`) must move to Bun ≥ 1.4.3.** On 1.3
  a man-in-the-middle with any certificate receives our RP certificate. The
  private key and the request do not leak. `tests/unit/bankid-tls-runtime.test.ts`
  fails on 1.3.14 by design. CI runs the latest Bun, so it cannot catch the
  image. Because of the runtime guard, the live client cannot even be built
  on 1.3: if wave 2 wires it up before the image moves, the API fails at
  boot instead of leaking. The Dockerfile change is a separate PR, and the
  owner decides when.
- `endUserIp` comes from `lib/clientIp.ts`, never a proxy's address.
- **Same-device flows only** compare `completionData.device.ipAddress` with
  it (session fixation), after normalising `::ffff:a.b.c.d`. In the QR flow
  it is the phone's address. They also use `returnUrl` with a nonce, on an
  origin in `allowedReturnOrigins`, not the deprecated `redirect`.
- **hintCode `started` → RFA15 (A) in the desktop program, RFA15 (B) on a
  phone.** BankID's own texts say so: (A) "på den här datorn … sätt in
  kortet i kortläsaren", (B) "på den här enheten". The library shows (B)
  for now; only the login UI knows the device, so wave 2 passes it in and
  adds the (A) text. That text has a typo of its own on BankID's page: no
  space in "datorn.Om".
- `env.ts` refuses the BankID stub when `NODE_ENV=production` (as ADR 35
  does for Stripe and Resend). With the stub on, anyone logs in as whoever
  the stub identity maps to. Decide explicitly what `DEMO_MODE` does.
- The `orderRef` comes from the server-side session, never the browser, and
  a completion is handled once (a second collect is `invalidParameters`).
  `BankIdOrder` holds `qrStartSecret`, so it is never sent to the browser.
- A collect result is never logged: app.ts's redaction does not cover
  `completionData.user`. Keep `completionData` (signature and OCSP
  response) for audit. `risk` is allow-listed, not merely "not high".
- A full login cannot be automated: BankID says "Testing can't be
  automated". The stub covers e2e; a person with a test BankID covers the
  real thing.
- Dates to watch: the test RP certificate expires 2029-05-28, and both
  TLS roots expire 2034-12-31.

**Amended 2026-12-17 — the image requirement is met.** `backend/Dockerfile`
and every `setup-bun` step in CI now pin the same Bun, 1.4.4 (the image by
digest), so CI tests the runtime production runs and
`bankid-tls-runtime.test.ts` now runs in CI on the image's Bun version. The
next Bun bump changes both places together.

---

## Open decisions

| Question | Status |
|---|---|
| Swagger/OpenAPI docs for the API? | Done — ADR 44 |
| Superadmin role above ADMIN? | Undecided |
| BullMQ dashboard for job monitoring? | Undecided |
| Frontend protected-route guards | Done — `RequireAuth`, a usability control; the API is the security |
| 2FA / BankID | Libraries ready (ADRs 57–59); wired into login in wave 2 |
