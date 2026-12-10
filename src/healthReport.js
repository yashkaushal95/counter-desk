"use strict";
const fs = require("fs");
const path = require("path");
const { db, DB_PATH, DATA_DIR } = require("./db");
const shared = require("./lib/shared");
const { localDateOf } = require("./localDate");
const { startupBuildId, computeBuildId } = require("./buildId");
const { eventsOnLocalDate } = require("./opsLog");
const { backupsDir, listBackups } = require("./backupOps");
const { checkStock } = require("./stockCheck");
const { buildSummary, KIND_LABELS, MODE_LABELS, formatDateLong, fmtTimestamp } = require("./dailySummary");

// The nightly health report (Phase 8). Gathers, then formats. It does not
// send -- src/mailer.js does that, exactly the relationship
// src/dailySummary.js already has with it.
//
// FIVE HARD REQUIREMENTS FROM THE SPEC, and where each is met here:
//
// 1. It must never be able to break the summary email or the app. Every
//    check runs inside safe() below; a check that throws contributes a
//    `failures` entry and a flag saying the check itself failed, and the
//    rest of the report is still built. The caller (src/dayClose.js) does
//    not await the send at all.
// 2. READ-ONLY. Nothing in this file writes to the database, and nothing
//    calls recordOpsEvent(). That is deliberate and has a cost worth
//    knowing: a health email that fails to send leaves no trace anywhere.
//    It is accepted because a broken SMTP account takes the summary email
//    down with it, and that one goes to a person who would notice.
//    ops_log.kind also carries a CHECK constraint (migrations 005/006/007),
//    so a new kind would have needed a migration this phase deliberately
//    does not have.
// 3. Bounded runtime. The supervisor log is read from its tail only
//    (MAX_LOG_TAIL_BYTES), every flag list is capped at MAX_FLAG_ITEMS,
//    and there is no loop whose length depends on anything but the row
//    counts already in the database.
// 4. Sources already durable: the database, ops_log, the supervisor log,
//    the backups folder, the filesystem. No new table, no new timer, no
//    new sampling process.
// 5. Nothing appears on the operator's screen. This phase touches no file
//    under public/, and the two endpoints server.js adds are linked from
//    nowhere.
//
// NOT A SECOND COMPUTATION OF ANYTHING. The day's-work section reads
// buildSummary(date) -- the same object the summary email is built from --
// so the two emails can never disagree about a figure. Margin comes from
// that object's `margin`, which is src/margin.js's marginForDay(), and
// `reconciled` is reported plainly rather than a number being printed that
// cannot be stood behind. Stock consistency is src/stockCheck.js.
// ops_log is read through src/opsLog.js, its only reader.
//
// WORDING. Every flag is a fact about a document, an item or a file, never
// a judgement about a person -- which is also why this report has its own
// recipient list, separate from the daily summary's. "EST 1042 line 2 has
// no rate", never "operator error on EST 1042". The same information, and
// it survives being forwarded, printed or read aloud.

// Read from the tail: the file is appended to for the life of the install
// and scripts/supervisor.js only rotates it past 2MB. 256KB is far more
// than one day of lines at any rate this machine has ever produced, and
// the report only ever describes one day.
const MAX_LOG_TAIL_BYTES = 256 * 1024;
// Every flag list is capped so one bad import can never produce an email
// thousands of lines long. The count is always stated in full even when
// the list is trimmed.
const MAX_FLAG_ITEMS = 8;
// The same epsilon src/dailySummary.js's outstanding() uses to decide a
// document still has a balance, so the "money owed to us" section of the
// summary email and the open-estimate flag here can never disagree about
// whether a bill is settled.
const BALANCE_EPSILON = 0.01;

// Thresholds live in settings so they can be changed with a PUT and no
// code change. Every default below was chosen from the live data on
// 25 Aug 2026, measured before this file was written:
//   discount_pct 20  -- the highest effective discount on any of the 78
//     live documents was about 14%, so this would have fired zero times
//     over the whole history so far.
//   line_qty 20      -- the highest quantity on any of the 98 live
//     document lines was 10; no line exceeded 10. 20 is twice the observed
//     maximum. It therefore
//     catches a trailing-zero mis-key from 2 upward but not from 1 to 10,
//     which is a real quantity that has already been billed once. Lower it
//     to 11 in settings if the miss matters more than the noise.
//   estimate_open_days 30 -- no live document of any kind currently
//     carries a balance at all, so this flag is quiet by construction
//     today.
//   disk_free_gb 10  -- C: had 103.54 GB free of 237.06 GB.
//   wal_mb 64        -- desk.sqlite-wal was 4,128,272 bytes against a
//     634,880-byte main file, which is its ordinary steady state; a low
//     threshold here would fire every single night. 64MB is a genuine
//     "checkpointing has stopped" signal rather than a normal WAL.
//   crash_exits 3    -- supervisor.log records ZERO "server exited" lines
//     on every local date from 15 Aug 2026 onward, across roughly thirty
//     restarts: a clean shutdown kills the supervisor before it can log
//     one. The only exits on record are the 13-14 Aug crash loop (660 and
//     496 lines respectively). Any exit at all is unusual; three is a loop.
const THRESHOLD_DEFAULTS = {
  health_flag_discount_pct: 20,
  health_flag_line_qty: 20,
  health_flag_estimate_open_days: 30,
  health_flag_disk_free_gb: 10,
  health_flag_wal_mb: 64,
  health_flag_crash_exits: 3,
};

function settingValue(key) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : "";
}

// A blank or unparseable setting falls back to the code default rather
// than producing a NaN that every comparison silently answers false to.
function threshold(key) {
  const n = Number(settingValue(key));
  return isFinite(n) && n >= 0 ? n : THRESHOLD_DEFAULTS[key];
}

/* ---------------------------------------------------------------- pure helpers */

function humanBytes(bytes) {
  if (bytes == null || !isFinite(bytes)) return "unknown";
  const b = Number(bytes);
  if (b < 1024) return `${b} bytes`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1048576).toFixed(1)} MB`;
  return `${(b / 1073741824).toFixed(1)} GB`;
}

function humanDuration(seconds) {
  if (seconds == null || !isFinite(seconds)) return "unknown";
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d} day${d === 1 ? "" : "s"}`);
  if (h) parts.push(`${h} hour${h === 1 ? "" : "s"}`);
  if (m || !parts.length) parts.push(`${m} minute${m === 1 ? "" : "s"}`);
  return parts.join(" ");
}

// Clock time only. Deliberately not fmtTimestamp() from dailySummary.js,
// which renders a full date and is reused verbatim wherever this report
// needs one -- this is a different rendering, for a list of times that all
// fall on the one date named at the top of the email.
function fmtClock(iso) {
  if (!iso) return "unknown";
  return new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
}

function docLabel(kind, number) {
  const k = KIND_LABELS[kind] || kind;
  return `${k.charAt(0).toUpperCase()}${k.slice(1)} ${number}`;
}

function onDate(iso) {
  return iso ? ` (dated ${shared.dmy(iso)})` : "";
}

// The discount a document carries, as a percentage of what it came to
// before discount -- for a threshold test ONLY. It never feeds a money
// figure: both operands are read back exactly as stored (documents.
// discount_value, and documents.subtotal, which src/server.js writes from
// src/lib/shared.js's totals().gross at save time), and the result is
// compared against a threshold and printed. The money arithmetic itself
// stays where it already lives -- shared.totals() at save time,
// src/margin.js at read time -- and nothing here re-derives any of it.
// Returns null when the percentage cannot honestly be worked out.
function discountPct(subtotal, discountType, discountValue) {
  const value = Number(discountValue) || 0;
  if (!value) return null;
  if (discountType !== "amount") return value;
  const gross = Number(subtotal);
  if (!isFinite(gross) || gross <= 0) return null;
  return (value / gross) * 100;
}

// scripts/supervisor.js writes exactly three line shapes this cares about,
// all prefixed with an ISO instant in square brackets:
//   [iso] supervisor started (pid N)
//   [iso] server started (pid N)
//   [iso] server exited (code N, signal S) after Nms - restarting in Nms
// Measured against the real log on 25 Aug 2026: every one of the 1,156
// "server exited" lines in it has the single normalised shape
// "server exited (code N, signal null) - restarting in Nms", and all 1,156
// fall on 13 and 14 Aug. Every local date from 15 Aug onward has zero of
// them across roughly thirty restarts, because a shutdown or a taskkill
// removes the supervisor before it can write one. So an exit line is by
// itself unusual, and counting them is the crash-loop signal the spec
// asks for. Codes seen: 1 (1,152 times) and 3221225786 (4 times); this
// deliberately reports the code rather than interpreting it.
function parseSupervisorLog(text, date) {
  const lines = String(text).split(/\r?\n/).filter(Boolean);
  const starts = [];
  const exits = [];
  lines.forEach((line) => {
    const m = /^\[([^\]]+)\]\s*(.*)$/.exec(line);
    if (!m) return;
    let day;
    try {
      day = localDateOf(m[1]);
    } catch (err) {
      return;
    }
    if (day !== date) return;
    const rest = m[2];
    if (/^server started/.test(rest)) {
      starts.push(m[1]);
      return;
    }
    const ex = /^server exited \(code ([^,]+), signal ([^)]*)\)/.exec(rest);
    if (ex) {
      exits.push({ at: m[1], code: ex[1].trim(), signal: ex[2].trim() });
    }
  });
  // A clean exit is not a crash. Nothing on this machine has ever written
  // "code 0", but reading it as clean costs nothing and is correct.
  const unexpected = exits.filter((e) => e.code !== "0");
  return { starts, exits, unexpected };
}

/* ---------------------------------------------------------------- the checks */

function processCheck() {
  const uptimeSeconds = process.uptime();
  return {
    pid: process.pid,
    uptimeSeconds,
    startedAt: new Date(Date.now() - uptimeSeconds * 1000).toISOString(),
  };
}

// startupBuildId() is the value frozen when this process started -- the
// same one /api/health reports as `buildId`, from the same memoised call,
// so the email and that endpoint can never name different builds.
// computeBuildId() is recomputed here, live, exactly as /api/health does
// for `buildIdCurrent`.
function codeCheck() {
  const atStart = startupBuildId();
  const current = computeBuildId();
  return { buildId: atStart, buildIdCurrent: current, stale: atStart !== current };
}

function supervisorCheck(date) {
  const file = path.join(DATA_DIR, "logs", "supervisor.log");
  let st;
  try {
    st = fs.statSync(file);
  } catch (err) {
    return { present: false, starts: [], exits: [], unexpected: [] };
  }
  const start = Math.max(0, st.size - MAX_LOG_TAIL_BYTES);
  const length = Math.min(st.size, MAX_LOG_TAIL_BYTES);
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  let text = buf.toString("utf8");
  // Reading from an offset can land mid-line; drop the partial first line
  // so it is never mis-parsed. Only when an offset was actually used.
  if (start > 0) text = text.slice(text.indexOf("\n") + 1);
  const parsed = parseSupervisorLog(text, date);
  return { present: true, sizeBytes: st.size, truncated: start > 0, ...parsed };
}

function diskCheck() {
  const root = path.parse(DB_PATH).root;
  const st = fs.statfsSync(root);
  const bsize = Number(st.bsize);
  return {
    root,
    totalBytes: Number(st.blocks) * bsize,
    freeBytes: Number(st.bavail) * bsize,
  };
}

function databaseCheck() {
  const rows = db.pragma("quick_check");
  const result = rows && rows.length ? String(rows[0].quick_check) : "no result";
  let dbBytes = null;
  let walBytes = null;
  try {
    dbBytes = fs.statSync(DB_PATH).size;
  } catch (err) {
    // Reported as unknown rather than failing the whole check.
  }
  try {
    walBytes = fs.statSync(DB_PATH + "-wal").size;
  } catch (err) {
    // No -wal file is a legitimate state, not an error.
    walBytes = 0;
  }
  return { quickCheck: result, ok: result === "ok", dbBytes, walBytes };
}

function backupCheck(date) {
  const events = eventsOnLocalDate("backup", date);
  const successes = events.filter((e) => e.status === "success");
  const errors = events.filter((e) => e.status === "error");
  const dir = backupsDir();
  const files = listBackups(dir); // newest first
  const newest = files.length ? files[0] : null;
  let newestBytes = null;
  let newestMtime = null;
  if (newest) {
    try {
      const st = fs.statSync(newest.path);
      newestBytes = st.size;
      newestMtime = new Date(st.mtimeMs).toISOString();
    } catch (err) {
      // The file was pruned or is mid-sync; the name is still reportable.
    }
  }
  return {
    dir,
    today: successes.length,
    failures: errors.map((e) => ({ at: e.at, detail: e.detail })),
    lastSuccessAt: successes.length ? successes[successes.length - 1].at : null,
    filesOnDisk: files.length,
    newestName: newest ? newest.name : null,
    newestBytes,
    newestMtime,
  };
}

function emailCheck(date) {
  const events = eventsOnLocalDate("email", date);
  return {
    sent: events.filter((e) => e.status === "success").map((e) => e.at),
    failures: events.filter((e) => e.status === "error").map((e) => ({ at: e.at, detail: e.detail })),
  };
}

// Phase 2c's recorded print outcome, which is what the spec says to use
// rather than inferring "saved but never printed" -- src/pdf.js writes one
// ops_log row per stage, each carrying "doc=<id>" in its detail, and a
// bill deliberately saved without printing writes no print rows at all.
// Stage strings read off the live ops_log on 25 Aug 2026 rather than from
// src/pdf.js's source: render_started, pdf_written, browser_closed,
// printer_status_checked, print_submitted, print_job_verifying,
// print_job_confirmed, print_job_not_confirmed, print_returned.
function printCheck(date) {
  const events = eventsOnLocalDate("print", date);
  const stage = (e) => String(e.detail || "").split(" ")[0];
  const docIdOf = (e) => {
    const m = /\bdoc=([^\s]+)/.exec(String(e.detail || ""));
    return m ? m[1] : null;
  };
  const submitted = events.filter((e) => stage(e) === "print_submitted").length;
  const confirmed = events.filter((e) => stage(e) === "print_job_confirmed" && e.status === "success").length;
  const failedIds = Array.from(
    new Set(events.filter((e) => e.status === "error").map(docIdOf).filter(Boolean))
  );
  const byId = new Map(
    db.prepare("SELECT id, kind, number, doc_date FROM documents").all().map((d) => [d.id, d])
  );
  return {
    submitted,
    confirmed,
    failed: failedIds.map((id) => {
      const d = byId.get(id);
      return d ? { kind: d.kind, number: d.number, doc_date: d.doc_date } : { kind: null, number: null, doc_date: null, id };
    }),
  };
}

/* ---------------------------------------------------------------- flag sources */

function negativeStock() {
  return db
    .prepare("SELECT id, brand, description, qty FROM items WHERE qty < 0 ORDER BY qty")
    .all()
    .map((r) => ({ ...r, label: [r.brand, r.description].filter(Boolean).join(" ") }));
}

function zeroRateLines() {
  return db
    .prepare(
      `SELECT d.kind, d.number, d.doc_date, dl.line_no, dl.description
       FROM document_lines dl JOIN documents d ON d.id = dl.document_id
       WHERE d.status = 'live' AND (dl.rate IS NULL OR dl.rate <= 0)
       ORDER BY d.doc_date DESC, dl.line_no`
    )
    .all();
}

function unnamedTaxInvoices() {
  return db
    .prepare(
      `SELECT kind, number, doc_date FROM documents
       WHERE status = 'live' AND kind IN ('TAX','PROFORMA')
         AND (party_name IS NULL OR TRIM(party_name) = '')
       ORDER BY doc_date DESC`
    )
    .all();
}

function largeDiscounts(limitPct) {
  return db
    .prepare(
      `SELECT kind, number, doc_date, subtotal, discount_type, discount_value
       FROM documents WHERE status = 'live' AND discount_value > 0`
    )
    .all()
    .map((d) => ({ ...d, pct: discountPct(d.subtotal, d.discount_type, d.discount_value) }))
    .filter((d) => d.pct != null && d.pct > limitPct)
    .sort((a, b) => b.pct - a.pct);
}

function largeLineQuantities(limitQty) {
  return db
    .prepare(
      `SELECT d.kind, d.number, d.doc_date, dl.line_no, dl.description, dl.qty
       FROM document_lines dl JOIN documents d ON d.id = dl.document_id
       WHERE d.status = 'live' AND dl.qty > ?
       ORDER BY dl.qty DESC`
    )
    .all(limitQty);
}

function oldOpenEstimates(date, minDays) {
  const rows = db
    .prepare(
      `SELECT d.kind, d.number, d.doc_date, d.party_name, d.total,
              COALESCE((SELECT SUM(amount) FROM payments WHERE document_id = d.id AND status = 'live'), 0) AS received
       FROM documents d WHERE d.status = 'live' AND d.kind = 'EST'`
    )
    .all();
  const today = new Date(date + "T00:00:00").getTime();
  return rows
    .map((r) => ({
      ...r,
      balance: Number(r.total) - Number(r.received),
      days: Math.max(0, Math.round((today - new Date(r.doc_date + "T00:00:00").getTime()) / 86400000)),
    }))
    .filter((r) => r.balance > BALANCE_EPSILON && r.days >= minDays)
    .sort((a, b) => b.days - a.days);
}

function cancelledOn(date) {
  return db
    .prepare("SELECT kind, number, doc_date, cancelled_at, cancelled_reason, total FROM documents WHERE status = 'cancelled'")
    .all()
    .filter((d) => d.cancelled_at && localDateOf(d.cancelled_at) === date);
}

/* ---------------------------------------------------------------- assembly */

// Adds one flag per item, capped, always stating the true count.
function pushCapped(flags, rows, render, moreLabel) {
  rows.slice(0, MAX_FLAG_ITEMS).forEach((r) => flags.push(render(r)));
  if (rows.length > MAX_FLAG_ITEMS) {
    flags.push(`...and ${rows.length - MAX_FLAG_ITEMS} more ${moreLabel}.`);
  }
}

// Machine problems first: if the app is running stale code or the database
// will not verify, everything below is being read through that. Then the
// day's own events, then long-standing data items, which repeat nightly
// until they are dealt with (per-flag change-since-yesterday tracking
// needs stored state and the spec defers it to v2 -- which is why every
// one of these carries the record's own date, so an old item is visibly
// not a new one).
function collectFlags(r) {
  const flags = [];
  const t = r.thresholds;

  if (r.laptop.code && r.laptop.code.stale) {
    flags.push(
      `The app is running older code (${r.laptop.code.buildId}) than what is on the laptop now (${r.laptop.code.buildIdCurrent}). It needs restarting before the newer code does anything.`
    );
  }
  if (r.laptop.database && !r.laptop.database.ok) {
    flags.push(`The database file did not pass its integrity check: ${r.laptop.database.quickCheck}.`);
  }
  if (r.laptop.disk && r.laptop.disk.freeBytes / 1073741824 < t.diskFreeGb) {
    flags.push(
      `Only ${(r.laptop.disk.freeBytes / 1073741824).toFixed(1)} GB free on ${r.laptop.disk.root} — below the ${t.diskFreeGb} GB mark.`
    );
  }
  if (r.laptop.database && r.laptop.database.walBytes != null && r.laptop.database.walBytes / 1048576 > t.walMb) {
    flags.push(
      `The database's write-ahead file has grown to ${humanBytes(r.laptop.database.walBytes)}, over the ${t.walMb} MB mark — it is normally a few MB.`
    );
  }
  if (r.laptop.backups) {
    if (!r.laptop.backups.today) {
      flags.push("No backup was recorded today.");
    }
    if (r.laptop.backups.failures.length) {
      const f = r.laptop.backups.failures;
      flags.push(
        `${f.length} backup attempt${f.length === 1 ? "" : "s"} failed today. Last one at ${fmtClock(f[f.length - 1].at)}: ${f[f.length - 1].detail || "no detail recorded"}.`
      );
    }
  }
  if (r.laptop.email && r.laptop.email.failures.length) {
    const f = r.laptop.email.failures;
    flags.push(
      `The daily summary email failed ${f.length} time${f.length === 1 ? "" : "s"} today. Last one at ${fmtClock(f[f.length - 1].at)}: ${f[f.length - 1].detail || "no detail recorded"}.`
    );
  }
  if (r.laptop.supervisor && r.laptop.supervisor.unexpected.length >= t.crashExits) {
    const u = r.laptop.supervisor.unexpected;
    const codes = Array.from(new Set(u.map((e) => e.code))).join(", ");
    flags.push(
      `The server stopped unexpectedly ${u.length} times today (exit code${codes.includes(",") ? "s" : ""} ${codes}) and was restarted each time.`
    );
  }

  if (r.work.summary && r.work.summary.margin && r.work.summary.margin.documents && !r.work.summary.margin.reconciled) {
    const n = r.work.summary.margin.reconcileFailures.length;
    flags.push(
      `The margin figures could not be checked against ${n} of today's saved bills (${r.work.summary.margin.reconcileFailures.map((f) => f.number).slice(0, MAX_FLAG_ITEMS).join(", ")}), so they are not shown below. The bills themselves are fine.`
    );
  }
  if (r.work.printing && r.work.printing.failed.length) {
    pushCapped(
      flags,
      r.work.printing.failed,
      (d) =>
        d.number
          ? `${docLabel(d.kind, d.number)} was sent to the printer today and the print was never confirmed.`
          : `A bill was sent to the printer today and the print was never confirmed (document ${d.id}).`,
      "unconfirmed prints today"
    );
  }
  if (r.data.cancelled && r.data.cancelled.length) {
    pushCapped(
      flags,
      r.data.cancelled,
      (d) =>
        `${docLabel(d.kind, d.number)}${onDate(d.doc_date)}, Rs ${shared.inr(d.total)}, was cancelled today${d.cancelled_reason ? " — " + d.cancelled_reason : ""}.`,
      "bills cancelled today"
    );
  }

  if (r.data.negativeStock && r.data.negativeStock.length) {
    pushCapped(
      flags,
      r.data.negativeStock,
      (i) => `${i.label} shows ${i.qty} in stock, which is below zero.`,
      "items below zero"
    );
  }
  if (r.data.ledger && r.data.ledger.length) {
    pushCapped(
      flags,
      r.data.ledger,
      (m) =>
        `${[m.brand, m.description].filter(Boolean).join(" ")} shows ${m.qty} in stock but its recorded stock moves add up to ${m.moveSum}.`,
      "items that do not match their stock moves"
    );
  }
  if (r.data.zeroRate && r.data.zeroRate.length) {
    pushCapped(
      flags,
      r.data.zeroRate,
      (l) => `${docLabel(l.kind, l.number)} line ${l.line_no} has no rate${onDate(l.doc_date)} — ${l.description}.`,
      "lines with no rate"
    );
  }
  if (r.data.unnamedTax && r.data.unnamedTax.length) {
    pushCapped(
      flags,
      r.data.unnamedTax,
      (d) => `${docLabel(d.kind, d.number)} has no customer name on it${onDate(d.doc_date)}.`,
      "tax invoices with no customer name"
    );
  }
  if (r.data.bigDiscount && r.data.bigDiscount.length) {
    pushCapped(
      flags,
      r.data.bigDiscount,
      (d) =>
        `${docLabel(d.kind, d.number)}${onDate(d.doc_date)} carries a discount of ${d.pct.toFixed(1)}% — ${d.discount_type === "amount" ? `Rs ${shared.inr(d.discount_value)} on Rs ${shared.inr(d.subtotal)} before discount` : `${d.discount_value}% entered`}.`,
      `bills discounted over ${t.discountPct}%`
    );
  }
  if (r.data.bigQty && r.data.bigQty.length) {
    pushCapped(
      flags,
      r.data.bigQty,
      (l) => `${docLabel(l.kind, l.number)} line ${l.line_no} is for ${l.qty} of ${l.description}${onDate(l.doc_date)}.`,
      `lines over ${t.lineQty}`
    );
  }
  if (r.data.openEstimates && r.data.openEstimates.length) {
    pushCapped(
      flags,
      r.data.openEstimates,
      (d) =>
        `${docLabel(d.kind, d.number)}${onDate(d.doc_date)} still has Rs ${shared.inr(d.balance)} unpaid after ${d.days} days — ${d.party_name || "no name on file"}.`,
      `estimates open over ${t.estimateOpenDays} days`
    );
  }

  return flags;
}

// The report object. Never throws: every check is wrapped, and a check
// that fails becomes both a `failures` entry and a flag, so a partial
// report is always visibly partial rather than quietly short.
function buildHealthReport(dateOverride) {
  const date = dateOverride || shared.todayISO();
  const failures = [];
  const safe = (label, fn, fallback) => {
    try {
      return fn();
    } catch (err) {
      failures.push({ label, error: err && err.message ? err.message : String(err) });
      return fallback;
    }
  };

  const thresholds = safe(
    "thresholds",
    () => ({
      discountPct: threshold("health_flag_discount_pct"),
      lineQty: threshold("health_flag_line_qty"),
      estimateOpenDays: threshold("health_flag_estimate_open_days"),
      diskFreeGb: threshold("health_flag_disk_free_gb"),
      walMb: threshold("health_flag_wal_mb"),
      crashExits: threshold("health_flag_crash_exits"),
    }),
    {
      discountPct: THRESHOLD_DEFAULTS.health_flag_discount_pct,
      lineQty: THRESHOLD_DEFAULTS.health_flag_line_qty,
      estimateOpenDays: THRESHOLD_DEFAULTS.health_flag_estimate_open_days,
      diskFreeGb: THRESHOLD_DEFAULTS.health_flag_disk_free_gb,
      walMb: THRESHOLD_DEFAULTS.health_flag_wal_mb,
      crashExits: THRESHOLD_DEFAULTS.health_flag_crash_exits,
    }
  );

  const report = {
    date,
    generatedAt: new Date().toISOString(),
    thresholds,
    laptop: {
      process: safe("the app's uptime", processCheck, null),
      code: safe("the code version", codeCheck, null),
      supervisor: safe("the restart log", () => supervisorCheck(date), null),
      disk: safe("free disk space", diskCheck, null),
      database: safe("the database check", databaseCheck, null),
      backups: safe("today's backups", () => backupCheck(date), null),
      email: safe("today's summary email", () => emailCheck(date), null),
    },
    work: {
      summary: safe("the day's figures", () => buildSummary(date), null),
      printing: safe("today's printing", () => printCheck(date), null),
    },
    data: {
      negativeStock: safe("stock below zero", negativeStock, null),
      ledger: safe("the stock ledger", () => checkStock().mismatches, null),
      zeroRate: safe("lines with no rate", zeroRateLines, null),
      unnamedTax: safe("tax invoices with no customer name", unnamedTaxInvoices, null),
      bigDiscount: safe("large discounts", () => largeDiscounts(thresholds.discountPct), null),
      bigQty: safe("large line quantities", () => largeLineQuantities(thresholds.lineQty), null),
      openEstimates: safe("open estimates", () => oldOpenEstimates(date, thresholds.estimateOpenDays), null),
      cancelled: safe("bills cancelled today", () => cancelledOn(date), null),
    },
    failures,
  };

  const flags = safe("the summary of what needs looking at", () => collectFlags(report), []);
  // A check that could not run is itself something to look at -- otherwise
  // a report missing half its checks would still say "laptop OK". This is
  // the spec's hard requirement 1: the email states that the health check
  // itself failed, and why.
  failures.forEach((f) => flags.push(`The nightly check could not check ${f.label}: ${f.error}`));
  report.flags = flags;
  return report;
}

function healthSubject(r) {
  const n = r.flags.length;
  if (!n) return `Counter Desk — laptop OK, ${r.date}`;
  return `Counter Desk — ${n} thing${n === 1 ? "" : "s"} to look at, ${r.date}`;
}

/* ---------------------------------------------------------------- formatting */

function formatHealthText(r) {
  const rp = shared.inr;
  const lines = [];
  lines.push("COUNTER DESK — nightly check");
  lines.push(formatDateLong(r.date));
  lines.push("");

  lines.push(
    r.flags.length
      ? `${r.flags.length} thing${r.flags.length === 1 ? "" : "s"} to look at. The rest of the check is below.`
      : "Nothing needs looking at. The laptop and the app are working normally."
  );
  lines.push("");

  if (r.flags.length) {
    lines.push("NEEDS LOOKING AT");
    r.flags.forEach((f) => lines.push(`- ${f}`));
    lines.push("");
  }

  lines.push("THE LAPTOP");
  const p = r.laptop.process;
  lines.push(
    p
      ? `App running since ${fmtTimestamp(p.startedAt)} — ${humanDuration(p.uptimeSeconds)} (process ${p.pid}).`
      : "App uptime: could not be read."
  );
  const c = r.laptop.code;
  lines.push(
    c
      ? c.stale
        ? `Code: running ${c.buildId}, but ${c.buildIdCurrent} is on the laptop — it needs restarting.`
        : `Code: ${c.buildId}, matching what is on the laptop.`
      : "Code version: could not be read."
  );
  const sup = r.laptop.supervisor;
  if (!sup) {
    lines.push("Restarts today: the restart log could not be read.");
  } else if (!sup.present) {
    lines.push("Restarts today: no restart log on this machine yet.");
  } else {
    lines.push(
      sup.starts.length
        ? `Restarts today: ${sup.starts.length} — ${sup.starts.map(fmtClock).join(", ")}.`
        : "Restarts today: none."
    );
    lines.push(
      sup.unexpected.length
        ? `Unexpected stops today: ${sup.unexpected.length} (exit code${Array.from(new Set(sup.unexpected.map((e) => e.code))).length === 1 ? "" : "s"} ${Array.from(new Set(sup.unexpected.map((e) => e.code))).join(", ")}).`
        : "Unexpected stops today: none."
    );
  }
  const disk = r.laptop.disk;
  lines.push(
    disk
      ? `Disk: ${(disk.freeBytes / 1073741824).toFixed(1)} GB free of ${(disk.totalBytes / 1073741824).toFixed(1)} GB on ${disk.root}`
      : "Disk: could not be read."
  );
  // (No full stop above: disk.root is a path ending in a separator, and a
  // period after "C:\" reads as part of it.)
  const dbc = r.laptop.database;
  lines.push(
    dbc
      ? `Database: integrity check ${dbc.quickCheck}. File ${humanBytes(dbc.dbBytes)}, write-ahead file ${humanBytes(dbc.walBytes)}.`
      : "Database: could not be checked."
  );
  const b = r.laptop.backups;
  if (!b) {
    lines.push("Backups: could not be read.");
  } else {
    // Two separate facts on two separate lines, on purpose. "Backups
    // today" is counted from ops_log; the newest file and the number kept
    // are read from the backups folder. Running them together as
    // "Backups today: 0 (652 KB)" -- which an earlier draft did -- hangs a
    // size off a count of nothing and reads as though the two came from one
    // place.
    lines.push(
      b.today
        ? `Backups today: ${b.today}${b.lastSuccessAt ? `, most recent at ${fmtClock(b.lastSuccessAt)}` : ""}.`
        : "Backups today: none recorded."
    );
    lines.push(
      b.newestName
        ? `Newest backup file: ${b.newestName}${b.newestBytes != null ? `, ${humanBytes(b.newestBytes)}` : ""}.`
        : "Newest backup file: none in the backups folder."
    );
    lines.push(`Backup files kept: ${b.filesOnDisk}, in ${b.dir}`);
    if (b.failures.length) lines.push(`Backup failures today: ${b.failures.length}`);
  }
  const em = r.laptop.email;
  if (!em) {
    lines.push("Summary email: could not be read.");
  } else {
    lines.push(
      em.sent.length
        ? `Summary email today: ${em.sent.length} sent (${em.sent.map(fmtClock).join(", ")}).`
        : "Summary email today: none sent yet."
    );
    if (em.failures.length) lines.push(`Summary email failures today: ${em.failures.length}`);
  }
  lines.push("");

  lines.push("THE DAY'S WORK");
  const s = r.work.summary;
  if (!s) {
    lines.push("The day's figures could not be read.");
  } else {
    const kindParts = ["EST", "TAX", "PROFORMA"]
      .filter((k) => s.bills.byKind[k])
      .map((k) => `${s.bills.byKind[k]} ${KIND_LABELS[k]}${s.bills.byKind[k] === 1 ? "" : "s"}`);
    lines.push(
      `Bills issued: ${s.bills.count}${kindParts.length ? " (" + kindParts.join(", ") + ")" : ""} — Rs ${rp(s.bills.total)} total`
    );
    lines.push(`Payments received: Rs ${rp(s.payments.total)}`);
    Object.keys(s.payments.byMode).forEach((mode) => {
      lines.push(`  ${MODE_LABELS[mode] || mode}: Rs ${rp(s.payments.byMode[mode])}`);
    });
    if (!Object.keys(s.payments.byMode).length) lines.push("  (none)");

    const pr = r.work.printing;
    lines.push(
      pr
        ? `Printing: ${pr.submitted} sent to the printer, ${pr.confirmed} confirmed printed, ${pr.failed.length} not confirmed.`
        : "Printing: could not be read."
    );

    // Margin comes straight off the same object the summary email uses,
    // which is src/margin.js's marginForDay(). The wording is the one
    // fixed by decision on 18 Aug 2026 and used identically in the summary
    // email and on both screens: value of goods sold, cost of those goods,
    // difference. Never the word "profit", and never a verdict on the day.
    const m = s.margin;
    if (!m.documents || !m.units) {
      lines.push("Goods sold: nothing with a landing price was billed today, so there is nothing to measure.");
    } else if (!m.reconciled) {
      lines.push("Goods sold: the figures did not reconcile against the saved bills, so they are not shown (see above).");
    } else {
      lines.push(`Value of goods sold: Rs ${rp(m.revenue)} (before tax, after discount)`);
      lines.push(`Cost of those goods: Rs ${rp(m.cost)}`);
      lines.push(`Difference: Rs ${rp(m.margin)} (${m.marginPct.toFixed(1)}%)`);
      if (m.unmeasured.lines) {
        const one = m.unmeasured.lines === 1;
        lines.push(
          `${m.unmeasured.lines} line${one ? "" : "s"} worth Rs ${rp(m.unmeasured.revenue)} ${one ? "has" : "have"} no landing price on record and ${one ? "is" : "are"} not counted above.`
        );
      }
    }
  }
  lines.push("");
  lines.push("— sent automatically by the Counter Desk app. This is the machine check, not the daily summary.");

  return lines.join("\n");
}

module.exports = {
  buildHealthReport,
  formatHealthText,
  healthSubject,
  // Exported for testing against fixtures without a database.
  parseSupervisorLog,
  discountPct,
  humanBytes,
  humanDuration,
  collectFlags,
  THRESHOLD_DEFAULTS,
  MAX_FLAG_ITEMS,
};
