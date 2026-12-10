"use strict";
const fs = require("fs");
const zlib = require("zlib");
// nodemailer: zero runtime dependencies, no install/postinstall script, no
// binding.gyp — confirmed via `npm view nodemailer` and a direct read of the
// installed package.json before adding it (the project notes' dependency-vetting
// rule: the shop laptop must never need a compiler). It's here to send the
// daily summary email (build plan Phase 6 spec, section 5) over Gmail SMTP
// using an app password stored in settings.
const nodemailer = require("nodemailer");
const { db } = require("./db");
const { recordOpsEvent } = require("./opsLog");
const { buildSummary, formatSummaryText } = require("./dailySummary");
const { redactedCopyForEmail } = require("./backupOps");
const shared = require("./lib/shared");
const { buildHealthReport, formatHealthText, healthSubject } = require("./healthReport");

function settingValue(key) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : "";
}

function recipients() {
  return ["email_recipient_1", "email_recipient_2", "email_recipient_3"]
    .map((k) => (settingValue(k) || "").trim())
    .filter(Boolean);
}

function smtpConfigured() {
  return !!(settingValue("smtp_sender_email") && settingValue("smtp_app_password"));
}

function makeTransport() {
  return nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: settingValue("smtp_sender_email"),
      pass: settingValue("smtp_app_password"),
    },
  });
}

// Setup screen's "Send test email now" — verifies sender/app-password/
// recipients work without waiting for the 20:00 scheduled send. Deliberately
// a plain message, not a simulated daily summary, so it never depends on
// there being any billing data (or a fresh backup) to test against. Logged
// as kind 'email_test', not 'email' — a test send must never be able to
// satisfy src/scheduler.js's isDue("email", NIGHTLY_EMAIL, ...) or read back
// as "last successful summary email" on the Setup/Summary pages; only a
// real sendDailySummary() success is kind='email'. The button itself still
// gives immediate pass/fail feedback via this function's own return
// value/throw, independent of ops_log, so nothing about the owner-facing
// confirmation changes.
async function sendTestEmail() {
  if (!smtpConfigured()) throw new Error("sender email and app password must be set in Setup first");
  const to = recipients();
  if (!to.length) throw new Error("at least one recipient email must be set in Setup first");
  try {
    await makeTransport().sendMail({
      from: settingValue("smtp_sender_email"),
      to,
      subject: "Counter Desk — test email",
      text:
        `This is a test email from the Counter Desk app, sent ${new Date().toLocaleString("en-IN")}.\n\n` +
        `If this arrived and looks right, the daily summary email is set up correctly.`,
    });
    recordOpsEvent("email_test", "success", `test email to ${to.join(", ")}`);
    return { ok: true };
  } catch (err) {
    recordOpsEvent("email_test", "error", err.message || String(err));
    throw err;
  }
}

// Gmail's own attachment cap is 25MB, but that's measured AFTER MIME
// base64-encodes the attachment (~37% inflation) plus headers — attaching
// right up to 25MB raw would actually be rejected. 18MB raw/gzipped keeps
// the encoded size safely under the real limit. The live attachment today
// is ~61KB compressed (per the project notes), so this is a guard against a future
// where the database has grown, not a threshold anything is near now.
const MAX_ATTACHMENT_BYTES = 18 * 1024 * 1024;

// daily -> attach every night; weekly -> attach only the night the weekly
// export also runs (Sunday), to cut inbox size while still sending the
// summary text every night; never -> never attach.
function shouldAttachTonight(setting, now) {
  if (setting === "daily") return true;
  if (setting === "weekly") return now.getDay() === 0;
  return false;
}

// Subject-line half of dailySummary.js's markerText() — see that function's
// comment for what each marker kind means. Only the rarer FINAL case (a
// button-triggered close-out after the plain 20:00 email) gets a marked
// subject; the ordinary case — including every plain 20:00 send — carries
// none (14 Aug 2026 relabelling: dropped the unconditional "interim"
// subject that used to caveat a follow-up most evenings never got).
function subjectFor(date, marker) {
  if (marker && marker.kind === "final") return `Counter Desk — daily summary (FINAL), ${date}`;
  return `Counter Desk — daily summary, ${date}`;
}

// backupResult is the { ok, path, error } returned by src/backupOps.js's
// runBackup(), which the caller (the scheduler, or src/dayClose.js's
// finishDay()) always runs immediately before this — so the email's own
// health line reports on TONIGHT's backup specifically, not just "the last
// successful one, from whenever that was". If email fails here, nothing
// about the backup itself is touched or retried — the backup already landed
// locally before this function was ever called (build plan Phase 6 spec,
// section 6: "never let an email problem cost a backup").
// dateOverride (YYYY-MM-DD) is threaded straight through to buildSummary()
// for a catch-up send covering a past business day (src/dayClose.js) — the
// subject line's date, and every "TODAY"/"STOCK" figure in the body, follow
// it automatically since summary.date IS dateOverride when given.
// marker (14 Aug 2026 — see dailySummary.js's markerText()) distinguishes a
// FINAL or gap-catch-up email from the ordinary single-summary case; null
// for every normal send, including every plain 20:00 one.
async function sendDailySummary(backupResult, dateOverride, marker) {
  const summary = buildSummary(dateOverride);
  const attachSetting = settingValue("email_attach_backup") || "daily";
  const willAttach = !!(backupResult && backupResult.ok && shouldAttachTonight(attachSetting, new Date()));

  let attachmentNote;
  if (!backupResult || !backupResult.ok) {
    attachmentNote =
      "The backup attempt FAILED — no copy is attached to this email. Check the Summary page for the error.";
  } else if (willAttach) {
    attachmentNote = "The backup is attached to this email (compressed).";
  } else {
    attachmentNote = "The backup succeeded but is not attached to this email (see Setup to change this).";
  }

  const text = formatSummaryText(summary, attachmentNote, marker);

  if (!smtpConfigured()) {
    recordOpsEvent("email", "error", "sender email / app password not configured");
    return { ok: false, error: "sender email / app password not configured" };
  }
  const to = recipients();
  if (!to.length) {
    recordOpsEvent("email", "error", "no recipient email configured");
    return { ok: false, error: "no recipient email configured" };
  }

  const mail = {
    from: settingValue("smtp_sender_email"),
    to,
    subject: subjectFor(summary.date, marker),
    text,
  };

  // The attachment is a REDACTED copy, never the local backup file itself —
  // that file (and every local backup in backup_dir) keeps the real
  // smtp_app_password, on purpose: it's on a disk the owner controls, and
  // the live database has the same value regardless. This copy is the one
  // that leaves the machine, to three inboxes this app doesn't control —
  // see backupOps.js's redactedCopyForEmail() and SECRET_SETTINGS_KEYS for
  // what's stripped and why. `redactedPath` is tracked so the temp file
  // gets deleted below whether the send succeeds or fails.
  let redactedPath = null;
  // Set only when an attachment was intended but didn't end up on the email
  // — read/redact failure, or (new) too large — so the ops_log detail line
  // below reflects what actually happened, not just what willAttach hoped
  // for; see renderOpsHealth() in public/app.js for where this surfaces.
  let attachmentSkippedReason = null;
  if (willAttach) {
    try {
      redactedPath = redactedCopyForEmail(backupResult.path);
      const raw = fs.readFileSync(redactedPath);
      const gz = zlib.gzipSync(raw);
      if (gz.length > MAX_ATTACHMENT_BYTES) {
        attachmentSkippedReason = `too large to email (${(gz.length / 1048576).toFixed(1)}MB compressed, over the ${(MAX_ATTACHMENT_BYTES / 1048576).toFixed(0)}MB limit)`;
        mail.text += `\n\n(The backup was ${attachmentSkippedReason} — sent without it. The backup file itself is still saved locally as usual.)`;
      } else {
        mail.attachments = [{ filename: `desk-${summary.date}.sqlite.gz`, content: gz }];
      }
    } catch (err) {
      // Backup file unreadable, or the redacted copy couldn't be built, for
      // some reason — send the email without the attachment rather than
      // fail the whole summary over it. Never fall back to attaching the
      // unredacted file — no attachment is the safe failure here, not a
      // leaked credential.
      attachmentSkippedReason = `could not be attached (${err.message})`;
      mail.text += `\n\n(Could not attach the backup file: ${err.message})`;
    }
  }

  try {
    await makeTransport().sendMail(mail);
    const attachNote = mail.attachments ? " (backup attached)" : attachmentSkippedReason ? ` (backup NOT attached — ${attachmentSkippedReason})` : "";
    const markerNote = marker ? ` [${marker.kind}]` : "";
    recordOpsEvent("email", "success", `sent to ${to.join(", ")}${attachNote}${markerNote}`);
    return { ok: true };
  } catch (err) {
    recordOpsEvent("email", "error", err.message || String(err));
    return { ok: false, error: err.message || String(err) };
  } finally {
    if (redactedPath) {
      try {
        fs.unlinkSync(redactedPath);
      } catch (err) {
        // Best-effort cleanup of a temp file — not worth failing the send
        // (already completed or already failed by this point) over.
      }
    }
  }
}

/* ===================== the nightly health report (Phase 8) ===================== */
// A SECOND, SEPARATE EMAIL, to a SEPARATE recipient list. The daily
// summary above goes to its own recipients and is untouched by this phase;
// the health report is a nightly list of things on the laptop and in the
// bills that need looking at, and it goes to the health-report recipients
// only. Settled on 20 Aug 2026, for a design reason rather than a technical
// one: emailing the person at the counter a daily automated audit of their
// own slips is not acceptable in this project, where the operator's dignity
// is a design constraint. The people who act on the flags receive them; the
// person they concern does not.
//
// The separation is structural, not a filter: recipients() above reads
// email_recipient_1/2/3 and this reads health_recipient_1/2/3. There is no
// code path by which a health report reaches the summary list.

function healthRecipients() {
  return ["health_recipient_1", "health_recipient_2", "health_recipient_3"]
    .map((k) => (settingValue(k) || "").trim())
    .filter(Boolean);
}

// A kill switch that needs no code change and no deploy: set
// health_report_enabled to "0" through PUT /api/settings and the nightly
// send stops, while the daily summary carries on untouched.
function healthReportEnabled() {
  return settingValue("health_report_enabled") !== "0";
}

// Never throws and never returns a rejected promise -- the spec's hard
// requirement 1 is that this can never break the summary email or the app,
// and its caller (src/dayClose.js) does not await it at all. Writes
// nothing to ops_log: the report is read-only by requirement 2, and
// ops_log.kind carries a CHECK constraint that a new kind would need a
// migration to widen.
//
// If the CHECK ITSELF fails outright -- not one section of it, which
// buildHealthReport() already absorbs into a flag, but the whole thing --
// this still sends, saying so and why. An email that admits it could not
// look is worth more than silence, which reads the same as a shut shop.
async function sendHealthReport(dateOverride) {
  const date = dateOverride || shared.todayISO();
  if (!healthReportEnabled()) return { ok: false, skipped: "health_report_enabled is off" };
  if (!smtpConfigured()) return { ok: false, error: "sender email / app password not configured" };
  const to = healthRecipients();
  if (!to.length) return { ok: false, error: "no health report recipient configured" };

  let subject;
  let text;
  try {
    const report = buildHealthReport(date);
    subject = healthSubject(report);
    text = formatHealthText(report);
  } catch (err) {
    subject = `Counter Desk — nightly check FAILED, ${date}`;
    text =
      `The nightly check could not be run at all for ${date}, so there is nothing to report ` +
      `about the laptop tonight.\n\nWhat went wrong:\n${err && err.message ? err.message : String(err)}\n\n` +
      `The daily summary email and the app itself are not affected by this — the check is ` +
      `read-only and separate from both.\n\n` +
      `— sent automatically by the Counter Desk app. This is the machine check, not the daily summary.`;
  }

  try {
    await makeTransport().sendMail({ from: settingValue("smtp_sender_email"), to, subject, text });
    return { ok: true, to };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

// Fire-and-forget, and deliberately so. src/dayClose.js's finishDay() is
// awaited by POST /api/day-close/finish, which the operator's "Finish for
// the day" button is waiting on -- a second SMTP round trip there would
// show up on his screen as a longer spinner, and the spec's requirement 5
// is that nothing this feature does is visible to him. Requirement 3 (must
// not delay the day-close) and requirement 1 (must never break it) both
// land the same way. Every failure path ends in a console line, never a
// rejected promise nobody is holding.
function dispatchHealthReport(dateOverride) {
  Promise.resolve()
    .then(() => sendHealthReport(dateOverride))
    .then((result) => {
      if (result.skipped) console.log(`health report: skipped — ${result.skipped}`);
      else if (!result.ok) console.error(`health report: not sent — ${result.error}`);
    })
    .catch((err) => {
      console.error(`health report: ${err && err.message ? err.message : String(err)}`);
    });
}

module.exports = {
  sendTestEmail,
  sendDailySummary,
  smtpConfigured,
  recipients,
  subjectFor,
  sendHealthReport,
  dispatchHealthReport,
  healthRecipients,
  healthReportEnabled,
};
