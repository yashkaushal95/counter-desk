-- Phase 6: a record of every backup / weekly-export / summary-email attempt,
-- successful or failed. Exists so a silent failure is never silent — the
-- Summary page's health section and the daily email's own health line both
-- read from this instead of trusting that "no error shown" means "it ran".
-- Append-only, like price_history/stock_moves — no updates, no deletes.
CREATE TABLE ops_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  kind    TEXT NOT NULL CHECK (kind IN ('backup','weekly_export','email')),
  status  TEXT NOT NULL CHECK (status IN ('success','error')),
  detail  TEXT,             -- file path on success, error message on failure
  at      TEXT NOT NULL
);
CREATE INDEX idx_ops_kind_at ON ops_log(kind, at);
