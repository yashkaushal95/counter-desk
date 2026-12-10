-- Payment capture (build plan section 11, confirmed with the accountant 8
-- Aug 2026). Append-only: never stored on documents, since that would break
-- the immutability invariant the moment a balance is settled later. Balance
-- due is always derived as documents.total - SUM(payments.amount) for its
-- non-cancelled rows — never stored, so it can never drift.
--
-- status/cancelled_at mirror documents' own cancel pattern (build plan
-- section 3): cancelling a document does not delete its payments, it flags
-- them, so money that changed hands stays a fact even when the document is
-- void. There is no CHECK on mode — a new mode should cost nothing later.
CREATE TABLE payments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id    TEXT NOT NULL REFERENCES documents(id),
  amount         REAL NOT NULL,
  mode           TEXT NOT NULL,   -- cash | upi | bank | card | finance | other
  reference      TEXT,            -- UPI ref, cheque no, last 4 digits
  received_at    TEXT NOT NULL,
  note           TEXT,
  status         TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','cancelled')),
  cancelled_at   TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX idx_pay_doc ON payments(document_id);
CREATE INDEX idx_pay_date ON payments(received_at, mode);
