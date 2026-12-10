-- Extends ops_log to cover the print path (src/pdf.js, src/platform/win.js):
-- every stage of a print attempt -- render started, pdf written, browser
-- closed, printer status checked, print submitted, print returned -- writes
-- a row here so a hang is diagnosable from the last stage reached, the same
-- way backup/weekly_export/email attempts already are. SQLite has no ALTER
-- TABLE ... ALTER CHECK, so the table is rebuilt with 'print' added to the
-- kind whitelist; existing rows carry over unchanged.
CREATE TABLE ops_log_new (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  kind    TEXT NOT NULL CHECK (kind IN ('backup','weekly_export','email','print')),
  status  TEXT NOT NULL CHECK (status IN ('success','error')),
  detail  TEXT,             -- file path / stage marker on success, error message on failure
  at      TEXT NOT NULL
);
INSERT INTO ops_log_new (id, kind, status, detail, at)
  SELECT id, kind, status, detail, at FROM ops_log;
DROP TABLE ops_log;
ALTER TABLE ops_log_new RENAME TO ops_log;
CREATE INDEX idx_ops_kind_at ON ops_log(kind, at);
