"use strict";
// In-process catch-up scheduler (build plan Phase 6 spec, sections 4 and 6).
// The shop laptop is only ever on ~11:00-21:00 and is off entirely on a day
// the shop doesn't open — there is no cron/Task Scheduler involved, and none
// should be: every job this module runs is driven by ticking a timer inside
// the same long-running server process the Startup-folder autostart already
// keeps alive, so "did today's backup run" is answered by asking this
// process, not by trusting a separate OS scheduler fired at all.
//
// The core idea: a job is "due" whenever the most recent required occurrence
// of its schedule (e.g. "19:30 today, or if that hasn't arrived yet, 19:30
// yesterday") is more recent than its last recorded SUCCESS in ops_log. That
// one rule produces both behaviours the spec asks for with no special-casing:
//   - normal night: laptop's been on all day, last success was last night's
//     19:30 run, nothing is due again until today's 19:30 arrives.
//   - missed day: laptop was off all of yesterday (holiday). It's turned on
//     today at 11:05. The most recent REQUIRED occurrence is yesterday's
//     19:30, which is after the last actual success (the day before) — due
//     immediately, so it runs at 11:05, still inside shop hours. Today's own
//     19:30 slot fires again later the same day, on schedule.
const { runBackup } = require("./backupOps");
const { runWeeklyExport } = require("./exportOps");
const { lastEvent, countEventsSince } = require("./opsLog");
const { finishDay, emailSettledSince } = require("./dayClose");
const shared = require("./lib/shared");

const SHOP_OPEN_HOUR = 11;
// Was 20 (7pm) — the owner closes ~20:45 most days, so the old bound left
// everything after 19:30 (the last hourly slot reachable before 20:00, plus
// the nightly 19:30 backup/email) uncovered until the next morning's 11:00
// catch-up: a ~15-hour single-point-of-failure window every night (13 Aug
// 2026). 21 extends hourly backup coverage through the 20:00 slot (any tick
// in 20:00-20:59 now runs it, same `mins < SHOP_CLOSE_HOUR*60` boundary as
// always — 21:00 itself is still excluded, so this gains the 20:00 slot, not
// a literal 21:00 one), which covers right up to actual closing time. It
// does not move the fixed 19:30/20:00 backup/email slots themselves — see
// src/dayClose.js / the desk sidebar's "Finish for the day" for closing
// *that* gap.
const SHOP_CLOSE_HOUR = 21;
const TICK_MS = 60 * 1000;

const NIGHTLY_BACKUP = { hour: 19, minute: 30 };
// Moved from 19:30 (14 Aug 2026, owner's explicit choice, replacing the
// "manual suppresses scheduled and vice versa" framing this file used to
// document here): a guaranteed, predictable-time email matters more than
// avoiding a rare duplicate, since the recipients aren't at the shop to
// notice a missing one. The shop closes 20:00-20:45 most days, so 20:00 is
// reliably still while the laptop is on. NIGHTLY_BACKUP above is
// deliberately untouched — backup and email are independently gated in
// runNightlyIfDue() below, they just no longer share one clock time.
const NIGHTLY_EMAIL = { hour: 20, minute: 0 };
// Independent of NIGHTLY_EMAIL above — the weekly CSV export is a full
// snapshot, not a week-scoped slice (see exportOps.js), so there is no
// "8pm" pressure on it the way there was for the summary email; it stays on
// the original 19:30 Sunday slot. In practice this almost always runs as a
// Monday catch-up instead, since the shop laptop is off on Sundays — see
// isDue()'s catch-up mechanism below, which this schedule uses the same way
// backup/email do.
const WEEKLY = { hour: 19, minute: 30, weekday: 0 }; // Sunday
// No fixed hour: every hour, on the hour (see mostRecentOccurrence below) —
// backup only; the nightly email summary stays on NIGHTLY_EMAIL, once a day.
const HOURLY = { minute: 0 };

// A job that keeps failing must not hammer ops_log/the mailer/the disk once
// per tick forever — found for real 12 Aug 2026: the daily summary email,
// never configured, produced 80 email/error rows at 60s intervals because
// isDue() only ever checked for a SUCCESS, so an all-failure window never
// stopped retrying. Once a due window has this many failed attempts logged
// against it, isDue() stands down until the NEXT scheduled occurrence moves
// the window forward — a transient failure still gets retried within its
// own window, it just isn't retried forever.
const MAX_ATTEMPTS_PER_WINDOW = 3;

function withinShopHours(now) {
  const mins = now.getHours() * 60 + now.getMinutes();
  return mins >= SHOP_OPEN_HOUR * 60 && mins < SHOP_CLOSE_HOUR * 60;
}

// The most recent moment matching {hour, minute[, weekday]} at or before
// `now`. weekday follows Date#getDay() (0 = Sunday). `hour` omitted (HOURLY)
// means "every hour, at :minute past" — the most recent such moment is this
// hour's if we've reached :minute already, else last hour's; unlike the
// fixed daily/weekly cases there is no day to step back, only an hour.
function mostRecentOccurrence(now, { hour, minute, weekday }) {
  const d = new Date(now.getTime());
  if (hour == null) {
    d.setMinutes(minute, 0, 0);
    if (d > now) d.setHours(d.getHours() - 1);
    return d;
  }
  d.setHours(hour, minute, 0, 0);
  if (weekday == null) {
    if (d > now) d.setDate(d.getDate() - 1);
    return d;
  }
  let guard = 0;
  while ((d.getDay() !== weekday || d > now) && guard < 8) {
    d.setDate(d.getDate() - 1);
    d.setHours(hour, minute, 0, 0);
    guard++;
  }
  return d;
}

// Due when the current required occurrence has no success yet AND hasn't
// already used up its retry budget. The budget is counted fresh from
// `required` every call rather than stored anywhere, so it automatically
// resets the moment the next scheduled occurrence moves `required` forward
// — no separate reset step to forget. A transient failure still gets
// retried (up to MAX_ATTEMPTS_PER_WINDOW) inside its own window; only a
// failure that keeps failing stops retrying before the window ends.
function isDue(kind, schedule, now) {
  const required = mostRecentOccurrence(now, schedule);
  const last = lastEvent(kind, "success");
  if (last && new Date(last.at) >= required) return false;
  const attempts = countEventsSince(kind, "error", required.toISOString());
  return attempts < MAX_ATTEMPTS_PER_WINDOW;
}

// Backup only, on top of (not instead of) the NIGHTLY_BACKUP slot below —
// the two schedules are independent, so around 19:00-19:30 they can both be
// "due" in the same tick; runNightlyIfDue's own isDue("backup",
// NIGHTLY_BACKUP, ...) check simply sees the hourly run's fresh success (if
// this function ran first in tick()) and skips its own backup rather than
// duplicating it.
async function runHourlyBackupIfDue(now) {
  if (!isDue("backup", HOURLY, now)) return;
  await runBackup();
}

// Direct clock check for "has today's fixed 20:00 email slot arrived yet" —
// deliberately NOT inferred from ops_log/day_close history the way isDue()
// below works. A run of no-activity days (dailySummary.js's hasActivity())
// leaves no ops_log 'email' row at all — a skip records only to day_close,
// never to ops_log — so on its own isDue()'s occurrence math could see a
// stale last success and call the email slot "due" well before 20:00. This
// plain minute-of-day comparison is what actually guarantees "before 20:00,
// no evaluation at all" regardless of that history.
function reachedNightlyEmailSlot(now) {
  const mins = now.getHours() * 60 + now.getMinutes();
  return mins >= NIGHTLY_EMAIL.hour * 60 + NIGHTLY_EMAIL.minute;
}

async function runNightlyIfDue(now) {
  const backupDue = isDue("backup", NIGHTLY_BACKUP, now);
  let backupResult = null;
  if (backupDue) backupResult = await runBackup();

  if (!reachedNightlyEmailSlot(now)) return;

  const today = shared.todayISO();
  const required = mostRecentOccurrence(now, NIGHTLY_EMAIL);
  // Already resolved — sent, or deliberately skipped — by an earlier tick
  // this same evening, or by a "Finish for the day" click landing in the
  // same window (both write the same day_close row via finishDay() below),
  // so there is nothing left for this tick to do. A FAILED attempt does not
  // count as settled, so isDue() next still gets to retry it.
  if (emailSettledSince(today, required.toISOString())) return;
  // Bounds retries the same way every other schedule in this file already
  // does (MAX_ATTEMPTS_PER_WINDOW failures within the current required
  // occurrence stop further attempts until the next occurrence moves it
  // forward) — sendDailySummary() (called from inside finishDay() below)
  // records an ops_log 'email' error row on every failure path, which is
  // exactly what this counts.
  if (!isDue("email", NIGHTLY_EMAIL, now)) return;

  if (!backupResult) {
    // Backup already succeeded earlier tonight (the 19:30 slot, or an
    // hourly tick this same minute — see runHourlyBackupIfDue()) and
    // isn't due again — reuse that result for the email's
    // attachment/health line rather than writing a second backup file
    // just to have something to attach.
    const lastGood = lastEvent("backup", "success");
    backupResult = lastGood ? { ok: true, path: lastGood.detail } : { ok: false, error: "no backup recorded today" };
  }
  // finishDay() (src/dayClose.js) is the one place that decides no_activity
  // / no_new_activity / an ordinary summary / a FINAL summary superseding
  // an earlier close — routing the scheduled slot through it (source
  // 'scheduled') rather than calling sendDailySummary() directly is what
  // lets an early manual close still get a correct 20:00 re-evaluation
  // instead of being silently suppressed by it, and lets its in-flight map
  // cover the race between this tick and a same-moment button click.
  await finishDay(today, "scheduled", { backupResult });
}

async function runWeeklyIfDue(now) {
  if (!isDue("weekly_export", WEEKLY, now)) return;
  await runWeeklyExport();
}

async function tick() {
  const now = new Date();
  if (!withinShopHours(now)) return;
  await runHourlyBackupIfDue(now);
  await runNightlyIfDue(now);
  await runWeeklyIfDue(now);
}

let timer = null;

// Called once from server.js at startup. Idempotent — a second call is a
// no-op rather than a second interval, in case something ever requires this
// module twice.
function startScheduler() {
  if (timer) return timer;
  tick().catch((err) => console.error("scheduler: tick failed:", err));
  timer = setInterval(() => {
    tick().catch((err) => console.error("scheduler: tick failed:", err));
  }, TICK_MS);
  if (timer.unref) timer.unref();
  return timer;
}

function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  startScheduler,
  stopScheduler,
  tick,
  isDue,
  mostRecentOccurrence,
  withinShopHours,
  // Exported alongside tick() itself (not just for internal use) because
  // each already takes `now` as a parameter — this makes the 19:30/20:00
  // boundary directly testable against a chosen instant, rather than only
  // reachable through tick()'s own new Date() at whatever moment a test
  // happens to run.
  runNightlyIfDue,
  runHourlyBackupIfDue,
  runWeeklyIfDue,
  SHOP_OPEN_HOUR,
  SHOP_CLOSE_HOUR,
  NIGHTLY_BACKUP,
  NIGHTLY_EMAIL,
  WEEKLY,
  HOURLY,
  MAX_ATTEMPTS_PER_WINDOW,
};
