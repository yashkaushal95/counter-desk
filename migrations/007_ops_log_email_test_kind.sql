-- A test send (Setup screen's "Send test email now") and a real nightly
-- daily-summary send both used to write kind='email' to ops_log, so
-- src/scheduler.js's isDue() -- and the Setup/Summary pages' "last
-- successful summary email" line -- could not tell them apart: a test sent
-- after 19:30 would silently satisfy that night's window and suppress the
-- real summary, or make the health display claim a summary succeeded when
-- only a test had. Test sends now use their own kind, 'email_test', so only
-- a real daily-summary success ever counts as kind='email'. SQLite has no
-- ALTER TABLE ... ALTER CHECK, so the table is rebuilt; existing rows carry
-- over unchanged (including past test-email rows, still correctly kind='email'
-- since they predate this fix -- not reclassified retroactively).
CREATE TABLE ops_log_new (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  kind    TEXT NOT NULL CHECK (kind IN ('backup','weekly_export','email','print','email_test')),
  status  TEXT NOT NULL CHECK (status IN ('success','error')),
  detail  TEXT,
  at      TEXT NOT NULL
);
INSERT INTO ops_log_new (id, kind, status, detail, at)
  SELECT id, kind, status, detail, at FROM ops_log;
DROP TABLE ops_log;
ALTER TABLE ops_log_new RENAME TO ops_log;
CREATE INDEX idx_ops_kind_at ON ops_log(kind, at);
