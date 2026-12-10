-- Records when a business day's daily-summary email was closed out via the
-- desk sidebar's "Finish for the day" action, the startup catch-up floor, or
-- the ordinary scheduled slot (src/dayClose.js). emailSentFor() reads
-- ops_log's own pre-existing kind='email' success record exactly the way it
-- always has, so a date closed out only by the ordinary 20:00 job --
-- including every day before this table existed -- is still correctly seen
-- as covered, with no backfill needed here.
--
-- One row per business_date (PRIMARY KEY): a retry after a failed attempt
-- (no internet, SMTP down) upserts over the same row rather than being
-- blocked by it, since email_ok only turns 1 once a send actually succeeds
-- -- see finishDay()'s ON CONFLICT upsert. Three source values exist:
-- 'manual' (the desk sidebar's "Finish for the day" button), 'floor'
-- (startup catch-up for an earlier day), and 'scheduled' (the ordinary
-- 20:00 nightly slot, written here by scheduler.js's runNightlyIfDue() via
-- finishDay()). 'scheduled' was added 19 Aug 2026, after this migration was
-- first written, which is why this comment originally listed only 'manual'
-- and 'floor'. The 20:00 path now both writes and reads this table --
-- writes its own outcome via finishDay(), and reads it (emailSettledSince())
-- to stop re-sending once tonight's email is already settled.
CREATE TABLE day_close (
  business_date TEXT PRIMARY KEY,
  source        TEXT NOT NULL,
  completed_at  TEXT NOT NULL,
  backup_ok     INTEGER NOT NULL,
  email_ok      INTEGER NOT NULL,
  email_error   TEXT
);
