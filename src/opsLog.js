"use strict";
const { db, nowISO } = require("./db");
const { localDateOf } = require("./localDate");

// The single record of every backup / weekly-export / summary-email /
// print attempt (build plan Phase 6 spec, section 6: "a backup or email
// that silently fails is worse than none" — extended to printing once the
// Phase 5 print path turned out to have awaits that could hang indefinitely
// with no error at all). Every caller in src/backupOps.js, src/exportOps.js,
// src/mailer.js and src/pdf.js writes here, success or failure, so the
// Summary page's health section, scripts/setup.js's smoke test, and a
// stuck-print postmortem all read from one place rather than each inferring
// "did it work" from a side effect (a file existing, no exception thrown).
// 'email' is a real nightly daily-summary attempt ONLY; a Setup-screen test
// send is 'email_test' — kept a separate kind (not just a differently-worded
// `detail`) specifically so src/scheduler.js's isDue("email", ...) and the
// Setup/Summary pages' "last successful summary email" line can never be
// satisfied by a test send. See migrations/007.
const KINDS = new Set(["backup", "weekly_export", "email", "print", "email_test"]);

function recordOpsEvent(kind, status, detail) {
  if (!KINDS.has(kind)) throw new Error(`recordOpsEvent: invalid kind "${kind}"`);
  if (status !== "success" && status !== "error") {
    throw new Error(`recordOpsEvent: invalid status "${status}"`);
  }
  const at = nowISO();
  db.prepare("INSERT INTO ops_log (kind, status, detail, at) VALUES (?, ?, ?, ?)").run(
    kind,
    status,
    detail == null ? null : String(detail),
    at
  );
  return { kind, status, detail: detail == null ? null : String(detail), at };
}

// Most recent event of a kind, optionally filtered to a status — e.g.
// lastEvent('backup', 'success') for "last time a backup actually worked",
// vs lastEvent('backup') for "the last attempt at all, worked or not".
function lastEvent(kind, status) {
  if (!KINDS.has(kind)) throw new Error(`lastEvent: invalid kind "${kind}"`);
  const sql = status
    ? "SELECT * FROM ops_log WHERE kind = ? AND status = ? ORDER BY id DESC LIMIT 1"
    : "SELECT * FROM ops_log WHERE kind = ? ORDER BY id DESC LIMIT 1";
  const params = status ? [kind, status] : [kind];
  return db.prepare(sql).get(...params) || null;
}

// Most recent N events of a kind, newest first — for a diagnosable pattern
// rather than just the latest data point (section 6: "record every attempt
// ... so a pattern is diagnosable").
function recentEvents(kind, limit = 20) {
  if (!KINDS.has(kind)) throw new Error(`recentEvents: invalid kind "${kind}"`);
  return db.prepare("SELECT * FROM ops_log WHERE kind = ? ORDER BY id DESC LIMIT ?").all(kind, limit);
}

// Count of events of a kind/status at or after `sinceISO` — src/scheduler.js
// uses this to bound retries within a single due window (a direct COUNT
// query, indexed by idx_ops_kind_at, rather than fetching recentEvents() and
// hoping the limit was large enough to see back that far).
function countEventsSince(kind, status, sinceISO) {
  if (!KINDS.has(kind)) throw new Error(`countEventsSince: invalid kind "${kind}"`);
  if (status !== "success" && status !== "error") {
    throw new Error(`countEventsSince: invalid status "${status}"`);
  }
  return db
    .prepare("SELECT COUNT(*) AS n FROM ops_log WHERE kind = ? AND status = ? AND at >= ?")
    .get(kind, status, sinceISO).n;
}

// Every event of a kind whose `at` falls on the LOCAL calendar date
// `date` (YYYY-MM-DD), oldest first — added for the nightly health report
// (Phase 8), which needs a whole day's rows rather than "the last N" and
// must never mistake a truncated list for an absence.
//
// Fetches the kind's rows and filters in JS rather than adding a SQL date
// range, matching every per-date helper in src/dailySummary.js and for the
// same two reasons: it reuses src/localDate.js's one boundary rule instead
// of a second, parallel implementation that could disagree with it at the
// edges, and at this app's scale the cost is nothing (782 'print' rows,
// the largest kind, on 25 Aug 2026). It lives here rather than in the
// caller because this module is ops_log's only reader as well as its only
// writer, and that discipline is what keeps the kind whitelist meaningful.
function eventsOnLocalDate(kind, date) {
  if (!KINDS.has(kind)) throw new Error(`eventsOnLocalDate: invalid kind "${kind}"`);
  return db
    .prepare("SELECT * FROM ops_log WHERE kind = ? ORDER BY id")
    .all(kind)
    .filter((r) => localDateOf(r.at) === date);
}

module.exports = { recordOpsEvent, lastEvent, recentEvents, countEventsSince, eventsOnLocalDate, KINDS };
