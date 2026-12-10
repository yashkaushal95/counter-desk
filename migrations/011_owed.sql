-- Phase 7b (25 Aug 2026): "Money we owe" -- the money going OUT, entered by the
-- operator himself. It is the mirror of the Outstanding balances tab, which
-- answers the same four questions pointed at customers: who, how much
-- altogether, how much has been settled, how much is left.
--
-- ADDITIVE ONLY. Two new tables and one index; nothing that already exists is
-- touched. It runs against the live database on the next server start
-- (src/server.js calls migrate() at require time, so the deploy's restart is
-- what applies it).
--
-- NO ACCOUNTING VOCABULARY REACHES THE SCREEN -- not "creditor", not "payable",
-- not "opening balance". The table names follow the same rule, for no better
-- reason than that there is no reason for the code to carry a word the screen
-- is not allowed to use.
--
-- THE BALANCE IS NEVER STORED. It is always
--   owed.amount - SUM(owed_payments.amount) over that entry's live rows,
-- derived on every read, exactly as src/payments.js's balanceForDocument()
-- derives a customer's balance from documents.total. A stored balance is a
-- second copy of a number that can drift from the rows underneath it, which is
-- this project's signature defect.
--
-- EVERY ENTRY IS EDITABLE AND EVERY PAYMENT IS REVERSIBLE, because the operator
-- mis-keys amounts. That is why `amount` is a plain editable column, and why
-- owed_payments carries the payments table's own status/cancelled_at pair
-- rather than being deleted: money that moved is a fact, and an undo has to
-- leave a trace behind it.
--
-- THE EDITABLE AMOUNT IS WHY THE GUARD HAS TWO HALVES. documents.total is
-- immutable, so src/payments.js's recordPayment() only ever has to stop a
-- payment from exceeding the bill. Here the amount owed can be corrected
-- downwards after money has already gone out, which reaches a negative balance
-- through a door the payment writer never sees. Both halves live in
-- src/owed.js, the single writer. Guarding one and not its twin is exactly the
-- defect the project notes record five times over.
--
-- THERE IS NO DATE THE DEBT AROSE, and none is invented. created_at is when the
-- operator typed the entry, which is a different thing, so neither this schema
-- nor the screen above it may present it as the age of a debt. The Outstanding
-- tab's "Days" column is honest because it counts from documents.doc_date, a
-- real date on a real document. There is no equivalent here.
--
-- archived follows items.archived exactly: an INTEGER flag
-- defaulting to 0, written through a PATCH that coerces with `? 1 : 0`. There is
-- no DELETE endpoint anywhere in this application and this migration adds no
-- reason for one.
--
-- No rows are seeded -- the list is the operator's from empty.
CREATE TABLE owed (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  who         TEXT NOT NULL,   -- free text, editable: "Supplier A", or "Supplier A inv 4471"
  amount      REAL NOT NULL,   -- how much is owed altogether; EDITABLE, guarded in src/owed.js
  note        TEXT,            -- operator's own words; NULL means no note
  archived    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- One row per payment made, never a running total -- the decision recorded in
-- the plan doc as "Creditors data model: each payment is its own row".
-- Deliberately shaped like migrations/004_payments.sql field for field,
-- including the absence of a CHECK on mode (a new way of paying should cost
-- nothing later) and the absence of a CHECK on amount, because the rule that
-- guards it is written in plain language in src/owed.js and shown to the
-- operator verbatim -- which a constraint failure could never be.
CREATE TABLE owed_payments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  owed_id      INTEGER NOT NULL REFERENCES owed(id),
  amount       REAL NOT NULL,
  mode         TEXT NOT NULL,   -- cash | upi | bank | card | finance | other
  reference    TEXT,            -- cheque no., UPI ref, last 4 digits
  paid_on      TEXT NOT NULL,   -- local calendar date, the operator's -- not an instant
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','cancelled')),
  cancelled_at TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX idx_owed_pay ON owed_payments(owed_id);
