"use strict";
const { db, nowISO } = require("./db");
const { runBackup } = require("./backupOps");
const { sendDailySummary, dispatchHealthReport } = require("./mailer");
const { localDateOf, hasActivity, hasActivitySince } = require("./dailySummary");

// The single writer of `day_close` (migration 009/010) -- mirrors the rest of
// this codebase's one-module-per-table discipline (opsLog.js/prices.js/
// stock.js/documents.js). See the migration's own comment for the table's
// exact role: it exists to make "did a MANUAL/FLOOR close-out already
// succeed for date D" answerable, which ops_log's kind='email' history alone
// can't do (that only answers "was ANY summary sent for D", not by whom --
// see emailSentFor()/lastEmailSuccessAtFor() below for the general check,
// kept deliberately separate from getDayClose()). Three source values are
// written here: 'manual' (the "Finish for the day" button, via
// POST /api/day-close/finish), 'floor' (the startup catch-up walk,
// runCatchUp() below), and 'scheduled' (the ordinary 20:00 slot,
// scheduler.js's runNightlyIfDue() -- added 19 Aug 2026).

function getDayClose(date) {
  return db.prepare("SELECT * FROM day_close WHERE business_date = ?").get(date) || null;
}

function recordDayClose(date, source, { backupOk, emailOk, emailError, emailSkippedReason }) {
  db.prepare(
    `INSERT INTO day_close (business_date, source, completed_at, backup_ok, email_ok, email_error, email_skipped_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(business_date) DO UPDATE SET
       source = excluded.source, completed_at = excluded.completed_at,
       backup_ok = excluded.backup_ok, email_ok = excluded.email_ok,
       email_error = excluded.email_error, email_skipped_reason = excluded.email_skipped_reason`
  ).run(date, source, nowISO(), backupOk ? 1 : 0, emailOk ? 1 : 0, emailError || null, emailSkippedReason || null);
  return getDayClose(date);
}

// Most recent successful 'email' ops_log row whose timestamp falls on
// `date` (local calendar day), or null. Scans ops_log directly rather than
// trusting day_close alone -- day_close records the OUTCOME of an
// evaluation (sent/skipped/failed), not the INSTANT a send succeeded, and
// this needs that instant (needed by finishDay() below to decide whether a
// later close-out should be marked FINAL, as superseding it, and to detect
// "anything since then").
function lastEmailSuccessAtFor(date) {
  const row = db
    .prepare("SELECT at FROM ops_log WHERE kind = 'email' AND status = 'success' ORDER BY id DESC")
    .all()
    .find((r) => localDateOf(r.at) === date);
  return row ? row.at : null;
}

// Was date D's summary emailed successfully, by ANY mechanism -- the
// ordinary 20:00 scheduler.js path, a manual "Finish for the day" click, or
// an earlier floor catch-up?
function emailSentFor(date) {
  return lastEmailSuccessAtFor(date) != null;
}

// Is date D "done" -- either a real email went out for it, or it was
// correctly determined that none was needed (email_skipped_reason set)?
// Deliberately does NOT treat a day_close row with neither (a real attempt
// that FAILED -- no internet, SMTP down) as done, so that case stays
// retryable: by the 20:00 scheduler.js slot for today (runNightlyIfDue()),
// or by the next startup's catch-up walk for a past date (runCatchUp()
// below). Falls back to emailSentFor() for a date that predates day_close
// entirely, or -- for any date before 19 Aug 2026, when the scheduler
// started writing day_close too -- was only ever covered by the scheduler's
// own ops_log-only path -- see emailSentFor()'s own comment.
function isDateCovered(date) {
  const row = getDayClose(date);
  if (row && (row.email_ok || row.email_skipped_reason)) return true;
  return emailSentFor(date);
}

// True when day_close already holds a SETTLED outcome for `date` -- a real
// send or a deliberate skip -- recorded at or after `sinceISO`. Used by
// scheduler.js's runNightlyIfDue() to stop re-invoking finishDay() once its
// own evaluation of tonight's slot has already landed. Deliberately
// narrower than isDateCovered(): isDateCovered() must stay blind to WHEN a
// prior close happened (an early manual click still counts as "date D is
// done" for anyone just asking that), but using it as the 20:00 slot's own
// re-entry gate is exactly what used to suppress that slot for the rest of
// the evening after an early close (see the project notes' "Finish for the day"
// section) -- this checks the close happened at or after THIS evaluation's
// required occurrence instead. A FAILED attempt recorded at or after
// `sinceISO` does not count as settled, so scheduler.js's own retry budget
// (its isDue()) still gets to retry it within the same evening.
function emailSettledSince(date, sinceISO) {
  const row = getDayClose(date);
  if (!row || new Date(row.completed_at) < new Date(sinceISO)) return false;
  return !!(row.email_ok || row.email_skipped_reason);
}

// business_date -> in-flight Promise. db.backup() and the SMTP send are both
// async, so unlike saveDocument()'s idempotency key (one synchronous
// better-sqlite3 transaction with a unique-index backstop), the concurrency
// guard here can't be a single atomic DB write -- this in-memory single-flight
// map is the equivalent guarantee for a double-click or a client retry that
// overlaps a still-running attempt: the second caller just awaits the first
// caller's own promise instead of starting a second backup+send. Sufficient
// because this app is one Node process with no worker threads touching this.
const inFlight = new Map();

// Runs a backup (unless one is handed in via extra.backupResult -- see
// runCatchUp() below) and, for exactly one business date, decides whether an
// email is needed at all before sending it:
//   - no email has gone out for `date` yet:
//       - no activity all day -> skip, email_skipped_reason='no_activity'
//         (a Sunday, a festival closure -- 14 Aug 2026, see hasActivity())
//       - otherwise -> send the ordinary summary (marked with a gap note if
//         extra.gapDates names preceding empty dates this same catch-up
//         walk already passed)
//   - an email already went out for `date` (this call's own source can be
//     'manual' -- the button, possibly after an earlier scheduled send
//     already succeeded today -- or 'scheduled' -- the 20:00 slot,
//     re-evaluating after an earlier manual close already succeeded today;
//     never 'floor', since the floor never revisits a date it already
//     covered and never targets today):
//       - nothing happened since that email -> skip,
//         email_skipped_reason='no_new_activity', confirmed on-screen
//         instead ("nothing new since the 8pm summary")
//       - otherwise -> send a FINAL email marked as superseding it
// Always records day_close, success/failure/skip alike, so the caller (the
// desk sidebar's button, or the startup floor) always has a definite
// outcome to show or log.
async function finishDay(date, source, extra) {
  if (inFlight.has(date)) return inFlight.get(date);

  const run = (async () => {
    const backupResult = (extra && extra.backupResult) || (await runBackup());
    const priorAt = lastEmailSuccessAtFor(date);
    let emailResult;
    let emailSkippedReason = null;

    if (!priorAt) {
      if (!hasActivity(date)) {
        emailResult = { ok: false, error: null };
        emailSkippedReason = "no_activity";
      } else {
        const gapDates = extra && extra.gapDates && extra.gapDates.length ? extra.gapDates : null;
        emailResult = await sendDailySummary(backupResult, date, gapDates ? { kind: "gap", gapDates } : null);
      }
    } else if (!hasActivitySince(priorAt)) {
      emailResult = { ok: false, error: null };
      emailSkippedReason = "no_new_activity";
    } else {
      emailResult = await sendDailySummary(backupResult, date, { kind: "final", supersedesAt: priorAt });
    }

    const dayClose = recordDayClose(date, source, {
      backupOk: backupResult.ok,
      emailOk: emailResult.ok,
      emailError: emailResult.ok ? null : emailResult.error,
      emailSkippedReason,
    });

    // The nightly health report (Phase 8) -- a separate email, to its own
    // recipient list, about whether the laptop and the app are healthy. THE
    // ONLY PLACE IT IS TRIGGERED. Coupled to the summary email's own send
    // decision, exactly as the spec asks, so it inherits the tested
    // scheduling, the "Finish for the day" close-out path and the startup
    // floor's catch-up for days the laptop was off, without duplicating any
    // of that gating.
    //
    // Sent whenever a summary email was ATTEMPTED -- which is exactly
    // `emailSkippedReason == null`, since both skip reasons above set it
    // and every send path leaves it null. Not gated on emailResult.ok: a
    // summary send that failed because nothing is configured is a machine
    // problem, and a health report saying so is the whole point.
    //
    // On a day deliberately closed with no summary at all (no_activity, a
    // Sunday or a festival closure; or no_new_activity, a second close with
    // nothing new to say) no health report goes out either. That leaves
    // absence ambiguous between "shop shut" and "laptop down" -- accepted
    // in the spec for v1, because a real heartbeat needs something off this
    // machine.
    //
    // NEVER awaited: see dispatchHealthReport() in src/mailer.js. Nothing
    // below this line, and nothing in the caller, can be delayed or broken
    // by it. dispatchHealthReport() is written never to throw and never to
    // reject; this try/catch is what makes that guarantee independent of
    // whether it stays true, because a synchronous throw here would reject
    // finishDay() AFTER day_close was already written -- the day would be
    // closed and the button would still report a failure.
    try {
      if (emailSkippedReason == null) dispatchHealthReport(date);
    } catch (err) {
      console.error(`health report: could not be started — ${err && err.message ? err.message : String(err)}`);
    }

    return { backupResult, emailResult, emailSkippedReason, dayClose };
  })();

  inFlight.set(date, run);
  try {
    return await run;
  } finally {
    inFlight.delete(date);
  }
}

function shiftDateBack(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() - 1);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Bounds the backward walk below so a corrupted/empty ops_log (or the very
// first run ever, against a database with no history at all) can't loop
// indefinitely -- 30 days comfortably covers any real shop closure
// (festival, holiday) with room to spare. Hitting this bound is a
// "should never happen" guard rail, not a real path -- logged, not thrown.
const MAX_LOOKBACK_DAYS = 30;

// Startup catch-up (14 Aug 2026 rewrite -- see the project notes). Walks backward
// from yesterday, one calendar day at a time: a date with real activity
// that was never covered gets a real close-out (email included, noting any
// empty dates just walked past); a date with no activity at all gets
// recorded as closed with no email and the walk continues further back; a
// date that's already covered (by any mechanism) stops the walk immediately
// -- there is nothing earlier that could still be uncovered, since every
// prior startup's own catch-up would already have walked past it. Never
// touches today -- see server.js's runStartupFloorCheck() for why that
// stays the 20:00 scheduled slot's and the button's job, not the floor's.
//
// Takes AT MOST ONE real backup for the whole walk, not one per date: every
// date this walk touches reflects the exact same current live database (a
// historical business date isn't a snapshot db.backup() can reach into the
// past for -- it only ever copies the live file, right now), so a second,
// third, ... backup during one walk would be byte-for-byte redundant.
async function runCatchUp() {
  const startCursor = localDateOf(new Date(Date.now() - 86400000).toISOString());
  if (isDateCovered(startCursor)) {
    return { action: "none", stoppedAt: startCursor, gapDates: [] };
  }

  const backupResult = await runBackup();
  let cursor = startCursor;
  const gapDates = [];
  for (let i = 0; i < MAX_LOOKBACK_DAYS; i++) {
    const outcome = await finishDay(cursor, "floor", {
      backupResult,
      gapDates: gapDates.length ? gapDates.slice() : undefined,
    });
    if (outcome.emailSkippedReason !== "no_activity") {
      return { action: "closed", date: cursor, gapDates, outcome };
    }
    gapDates.push(cursor);
    cursor = shiftDateBack(cursor);
    if (isDateCovered(cursor)) {
      return { action: "gap_only", stoppedAt: cursor, gapDates };
    }
  }
  return { action: "bound", stoppedAt: cursor, gapDates };
}

module.exports = {
  getDayClose,
  recordDayClose,
  emailSentFor,
  lastEmailSuccessAtFor,
  isDateCovered,
  emailSettledSince,
  finishDay,
  runCatchUp,
};
