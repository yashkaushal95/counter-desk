"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");
const { db } = require("./db");
const platform = require("./platform");
const { recordOpsEvent } = require("./opsLog");

const FILE_RE = /^desk-(\d{8})-(\d{6})\.sqlite$/;
const DAILY_KEEP = 30;
const MONTHLY_KEEP = 12;
// Backups run hourly during shop hours now (src/scheduler.js's HOURLY
// schedule), not just once nightly — thinning "today" down to one file
// immediately, the way the daily rule already did for older days, would
// throw away the intra-day history hourly backups exist to keep. The most
// recent FULL_RESOLUTION_DAYS calendar days are exempted from thinning
// entirely; DAILY_KEEP/MONTHLY_KEEP keep their existing meaning for
// everything older than that.
const FULL_RESOLUTION_DAYS = 2;

function settingValue(key) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : "";
}

// A persisted backup_dir can outlive the machine it was detected on — Phase
// 6's own deployment path is "copy the whole database onto a different
// computer" (PHASE6_WINDOWS_DEPLOYMENT.md step 2), and settings.backup_dir
// travels right along with it. A value that isn't even a plausible absolute
// path on the OS running right now can never be correct, so it's treated the
// same as unset rather than trusted. Caught for real on the 2026-08-12
// Windows deployment: a Mac iCloud path ("/Users/.../Mobile Documents/...")
// survived the database transplant, and since Node resolves a leading "/" on
// Windows against the current drive root instead of rejecting it, the next
// backup silently succeeded — into C:\Users\<name>\...\Backups instead of
// OneDrive.
function looksLikeOwnPlatformPath(p) {
  return process.platform === "win32"
    ? /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\")
    : p.startsWith("/");
}

// Precedence: DESK_BACKUPS_DIR env var (power-user/testing override) >
// settings.backup_dir (the Setup-screen override, so the owner never needs
// an env var) > platform.defaultBackupDir() (OneDrive on Windows / iCloud
// Drive on macOS if present, else a Backups folder next to the data dir —
// always outside the repo either way, per build plan Phase 6 spec).
function backupsDir() {
  if (process.env.DESK_BACKUPS_DIR) return path.resolve(process.env.DESK_BACKUPS_DIR);
  const configured = settingValue("backup_dir");
  if (configured && looksLikeOwnPlatformPath(configured)) return configured;
  return platform.defaultBackupDir();
}

function timestamp(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

function listBackups(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return [];
  }
  return names
    .map((name) => {
      const m = FILE_RE.exec(name);
      if (!m) return null;
      const day = m[1]; // YYYYMMDD
      return { name, day, month: day.slice(0, 6), path: path.join(dir, name) };
    })
    .filter(Boolean)
    .sort((a, b) => (a.name < b.name ? 1 : -1)); // newest first
}

// Keeps EVERY backup from the most recent FULL_RESOLUTION_DAYS calendar
// days, then the 30 most recent distinct calendar days OLDER than that in
// full-resolution-exempt form (same-day duplicates thinned to the newest of
// that day — the original rule, just shifted to start past the exempt
// days), then the EARLIEST backup of each of the next 12 distinct months
// back as a monthly marker. Everything else is deleted. Only ever touches
// files matching the desk-<date>-<time>.sqlite pattern this module itself
// writes, and only inside the one backups directory — a stray file
// something else left there is never touched.
function pruneRetention(dir) {
  const files = listBackups(dir); // newest first
  if (!files.length) return;

  const recentDays = [];
  for (const f of files) {
    if (recentDays.length >= FULL_RESOLUTION_DAYS) break;
    if (!recentDays.includes(f.day)) recentDays.push(f.day);
  }
  const fullResolutionDays = new Set(recentDays);

  const dailyKeep = new Set();
  const seenOlderDays = new Set();
  for (const f of files) {
    if (fullResolutionDays.has(f.day)) {
      dailyKeep.add(f.name);
      continue;
    }
    if (seenOlderDays.has(f.day)) continue;
    seenOlderDays.add(f.day);
    if (seenOlderDays.size <= DAILY_KEEP) dailyKeep.add(f.name);
  }

  const byMonthEarliest = new Map();
  for (const f of [...files].reverse()) {
    // oldest first
    if (!byMonthEarliest.has(f.month)) byMonthEarliest.set(f.month, f.name);
  }
  const months = [...byMonthEarliest.keys()].sort().reverse().slice(0, MONTHLY_KEEP);
  const monthlyKeep = new Set(months.map((m) => byMonthEarliest.get(m)));

  for (const f of files) {
    if (dailyKeep.has(f.name) || monthlyKeep.has(f.name)) continue;
    try {
      fs.unlinkSync(f.path);
    } catch (err) {
      // Best-effort — e.g. a file mid-sync to a cloud folder. Left for the
      // next run to retry rather than treated as fatal to this one.
    }
  }
}

// Holds the in-flight runBackup() promise, if any -- see runBackup() below.
// A single slot, not a Map like dayClose.js's per-date one: there is only
// ever one backup destination in play at a time, never multiple independent
// keys.
let inFlightBackup = null;

// The nightly (or manual) SQLite snapshot — db.backup(), never a raw file
// copy of the live WAL database (a copy of desk.sqlite alone can miss the
// most recent writes, which is exactly why db.backup() exists). Records
// success or failure in ops_log either way, then prunes retention on
// success. Never throws — callers (the scheduler, scripts/backup.js,
// scripts/setup.js's smoke test) all just check result.ok.
//
// Single-flight: two callers landing while a backup is already running
// (found for real 17 Aug 2026 — a startup catch-up and the hourly schedule
// firing 49ms apart, both resolving `timestamp()`'s second-precision name to
// the same file) share the one in-flight attempt instead of racing to write
// the same destination path twice — the second caller just awaits the
// first's result rather than starting its own.
async function runBackup() {
  if (inFlightBackup) return inFlightBackup;
  const run = (async () => {
    const dir = backupsDir();
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `desk-${timestamp(new Date())}.sqlite`);
    try {
      await db.backup(dest);
      recordOpsEvent("backup", "success", dest);
      pruneRetention(dir);
      return { ok: true, path: dest };
    } catch (err) {
      recordOpsEvent("backup", "error", err.message || String(err));
      return { ok: false, error: err.message || String(err) };
    }
  })();
  inFlightBackup = run;
  try {
    return await run;
  } finally {
    inFlightBackup = null;
  }
}

// Settings values that must never leave this machine, even inside an email
// attachment — see src/mailer.js's use of this list. Audited 14 Aug 2026
// against every key in SETTINGS_DEFAULTS (src/server.js): bank_account_no,
// bank_ifsc, shop_gstin and shop_pan are already printed on every invoice
// handed to a customer, so an email attachment discloses nothing about them
// that isn't already on paper; email_recipient_1/2/3 are the very inboxes
// this email is sent to, so redacting them from their own copy would be
// pointless. Only smtp_app_password is a credential in the sense
// that matters here — knowing it lets someone send email as this business's
// Gmail account. Local backups in the configured backup_dir are NOT run
// through this — they're on a disk the owner controls, and the live
// database has the same value regardless, so redacting the local copy would
// only make restoring from it harder for no real gain.
const SECRET_SETTINGS_KEYS = ["smtp_app_password"];

// Builds a scratch COPY of an already-written backup with every key in
// SECRET_SETTINGS_KEYS blanked to an empty string (never a placeholder like
// "[REDACTED]" — src/mailer.js's smtpConfigured() treats a falsy value as
// "not configured" and fails cleanly with that message; a non-empty
// placeholder would instead be handed to nodemailer as a real password and
// fail with a confusing Gmail auth error instead), then VACUUMs the copy so
// the redacted bytes are actually gone from the file rather than just
// hidden from a query — SQLite does not guarantee a freed page's old
// content is overwritten on UPDATE alone; VACUUM rebuilds the whole file
// from only current, live rows. The ORIGINAL backup file is never opened
// for writing and never touched. Caller owns the returned path and must
// delete it once done — this is a temp file, not a retained backup.
function redactedCopyForEmail(sourcePath) {
  const dest = path.join(
    os.tmpdir(),
    `desk-email-redacted-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`
  );
  fs.copyFileSync(sourcePath, dest);
  const scratch = new Database(dest);
  try {
    const blank = scratch.prepare("UPDATE settings SET value = '' WHERE key = ?");
    for (const key of SECRET_SETTINGS_KEYS) blank.run(key);
    scratch.exec("VACUUM");
  } finally {
    scratch.close();
  }
  return dest;
}

module.exports = {
  runBackup,
  backupsDir,
  pruneRetention,
  listBackups,
  DAILY_KEEP,
  MONTHLY_KEEP,
  FULL_RESOLUTION_DAYS,
  looksLikeOwnPlatformPath,
  redactedCopyForEmail,
  SECRET_SETTINGS_KEYS,
};
