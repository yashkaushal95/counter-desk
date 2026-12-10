"use strict";
const { db } = require("./db");
const shared = require("./lib/shared");
const { checkStock } = require("./stockCheck");
const { lastEvent } = require("./opsLog");
// localDateOf() used to be defined here. It moved to src/localDate.js in
// Phase 5 because src/margin.js needs it too and requiring it back out of
// this file would be a module cycle. It is still re-exported at the bottom
// of this file unchanged, so src/dayClose.js and every other caller is
// unaffected — and there is still exactly one copy of it.
const { localDateOf } = require("./localDate");
const { marginForDay } = require("./margin");

const KIND_LABELS = { EST: "estimate", TAX: "tax invoice", PROFORMA: "proforma" };
const MODE_LABELS = { cash: "Cash", upi: "UPI", bank: "Bank", card: "Card", finance: "Finance", other: "Other" };

function billsToday(today) {
  const docs = db
    .prepare("SELECT * FROM documents WHERE status = 'live'")
    .all()
    .filter((d) => localDateOf(d.created_at) === today);
  const byKind = { EST: 0, TAX: 0, PROFORMA: 0 };
  let total = 0;
  docs.forEach((d) => {
    byKind[d.kind] = (byKind[d.kind] || 0) + 1;
    total += Number(d.total) || 0;
  });
  return { count: docs.length, byKind, total, docs };
}

function paymentsToday(today) {
  const rows = db
    .prepare("SELECT * FROM payments WHERE status = 'live'")
    .all()
    .filter((p) => localDateOf(p.created_at) === today);
  const byMode = {};
  let total = 0;
  rows.forEach((p) => {
    byMode[p.mode] = (byMode[p.mode] || 0) + Number(p.amount);
    total += Number(p.amount);
  });
  return { total, byMode };
}

// Payments that were 'live' and got flagged 'cancelled' today because the
// document they were against was voided today (cancelPaymentsForDocument,
// called from billing.js's voidDocument) — money that physically changed
// hands against a bill that no longer exists. Scoped to today, same as the
// rest of this section, so a real refund obligation shows up in the email
// the same evening it happens rather than only being visible to someone who
// opens Saved Bills and notices the "Refund due" marker there.
function refundsToday(today) {
  const rows = db
    .prepare(
      `SELECT p.amount, p.mode, p.cancelled_at, d.kind, d.number, d.party_name
       FROM payments p JOIN documents d ON d.id = p.document_id
       WHERE p.status = 'cancelled'`
    )
    .all()
    .filter((p) => localDateOf(p.cancelled_at) === today);
  return { count: rows.length, total: rows.reduce((a, p) => a + Number(p.amount), 0), rows };
}

// Live documents created today whose balance is still positive — "left
// unpaid TODAY", not every unpaid document in the system (that's the
// separate "money owed to us" section, covering all history).
function unpaidToday(docsToday) {
  const balanceStmt = db.prepare("SELECT COALESCE(SUM(amount),0) AS r FROM payments WHERE document_id = ? AND status='live'");
  let count = 0;
  let value = 0;
  docsToday.forEach((d) => {
    const received = balanceStmt.get(d.id).r;
    const balance = Number(d.total) - received;
    if (balance > 0.01) {
      count++;
      value += balance;
    }
  });
  return { count, value };
}

const MANUAL_STOCK_KINDS = new Set(["adjust", "damage", "writeoff", "personal_use", "correction"]);
const KIND_NOTE_LABELS = { adjust: "adjustment", damage: "damage", writeoff: "write-off", personal_use: "personal use", correction: "correction" };

// Manual stock adjustments made today. Units sold and the cost of those
// goods USED to be computed here too, from stock_moves valued at the item's
// CURRENT cost, and printed as "Units sold today: N (cost value Rs X)".
// That basis was wrong twice over. It never subtracted the sale_cancel move
// a cancellation writes (src/billing.js's voidDocument), so a bill cancelled
// the same day kept its full cost in the figure while billsToday() correctly
// dropped its revenue — and items.cost moves after the sale, so even a clean
// day drifted. Measured against real data on 23 Aug 2026 it was materially
// out on 5 of the 11 trading days -- on the worst, reporting cost of goods
// sold at more than twice the goods actually sold and kept, and on another
// showing a cost for a day every one of whose bills had been cancelled.
//
// Both figures now come from src/margin.js — the single computation, shared
// with the Summary tab and the Price history tab's "Realised margin" card —
// so the email's units, its cost and its margin can never disagree with each
// other or with either screen. This function keeps only what it is genuinely
// the authority on.
function stockToday(today) {
  const moves = db.prepare("SELECT * FROM stock_moves").all().filter((m) => localDateOf(m.at) === today);
  const itemCache = new Map();
  const itemOf = (id) => {
    if (!itemCache.has(id)) itemCache.set(id, db.prepare("SELECT description, brand FROM items WHERE id = ?").get(id) || null);
    return itemCache.get(id);
  };

  const adjustments = moves
    .filter((m) => MANUAL_STOCK_KINDS.has(m.kind))
    .map((m) => {
      const it = itemOf(m.item_id);
      return {
        description: it ? [it.brand, it.description].filter(Boolean).join(" ") : m.item_id,
        delta: Number(m.delta),
        kindLabel: KIND_NOTE_LABELS[m.kind] || m.kind,
        note: m.note || "",
      };
    });

  return { adjustments };
}

function stockPosition() {
  const rows = db.prepare("SELECT qty, cost FROM items WHERE archived = 0").all();
  const units = rows.reduce((a, r) => a + Number(r.qty), 0);
  const value = rows.reduce((a, r) => a + Number(r.qty) * (r.cost != null ? Number(r.cost) : 0), 0);
  return { units, value };
}

function outstanding() {
  const rows = db
    .prepare(
      `SELECT d.id, d.kind, d.number, d.doc_date, d.party_name, d.total,
              COALESCE((SELECT SUM(amount) FROM payments WHERE document_id = d.id AND status='live'),0) AS received
       FROM documents d WHERE d.status = 'live'`
    )
    .all();
  const today = shared.todayISO();
  const balances = rows
    .map((r) => ({
      ...r,
      balance: r.total - r.received,
      days: Math.max(0, Math.round((new Date(today) - new Date(r.doc_date)) / 86400000)),
    }))
    .filter((r) => r.balance > 0.01);
  balances.sort((a, b) => b.days - a.days);
  return {
    count: balances.length,
    total: balances.reduce((a, b) => a + b.balance, 0),
    oldest: balances.slice(0, 3),
  };
}

function health() {
  const stock = checkStock();
  return {
    stockOk: stock.mismatches.length === 0,
    mismatchCount: stock.mismatches.length,
    lastBackupSuccess: lastEvent("backup", "success"),
    lastBackupAttempt: lastEvent("backup"),
  };
}

// Did business date `date` (YYYY-MM-DD, local calendar day) have ANY
// documents, payments or stock movements? Used by src/dayClose.js to decide
// whether a day needs an email at all (14 Aug 2026 — a Sunday or festival
// closure has none of these, and must be recorded as closed with no email
// rather than sending an empty summary). Deliberately broader than
// billsToday()/refundsToday() above: a document created AND cancelled the
// same day with no payment ever against it would be invisible to both of
// those (built for a human-readable summary, not an activity test), but is
// still real work at the counter and must count here. Fetches full tables
// and filters in JS, matching every other per-date helper in this file —
// fine at this app's scale (one small shop's history), and
// reuses the exact same localDateOf() boundary logic those helpers already
// rely on instead of a second, parallel SQL date-range implementation that
// could disagree with it at the edges.
function hasActivity(date) {
  const docs = db.prepare("SELECT created_at, status, cancelled_at FROM documents").all();
  if (docs.some((d) => localDateOf(d.created_at) === date || (d.status === "cancelled" && d.cancelled_at && localDateOf(d.cancelled_at) === date))) {
    return true;
  }
  const pays = db.prepare("SELECT created_at, status, cancelled_at FROM payments").all();
  if (pays.some((p) => localDateOf(p.created_at) === date || (p.status === "cancelled" && p.cancelled_at && localDateOf(p.cancelled_at) === date))) {
    return true;
  }
  const moves = db.prepare("SELECT at FROM stock_moves").all();
  return moves.some((m) => localDateOf(m.at) === date);
}

// Same three tables as hasActivity(), but "at or after an exact instant"
// rather than "on a calendar date" — used when a summary already went out
// earlier TODAY (src/dayClose.js's finishDay()) and the question is whether
// anything happened since that specific email, not whether today as a whole
// had activity (today obviously did, or there'd be nothing to have emailed
// in the first place). Plain instant comparison, no timezone conversion
// needed since ISO timestamps compare correctly as absolute instants.
function hasActivitySince(sinceISO) {
  const since = new Date(sinceISO).getTime();
  const docs = db.prepare("SELECT created_at, status, cancelled_at FROM documents").all();
  if (docs.some((d) => new Date(d.created_at).getTime() > since || (d.status === "cancelled" && d.cancelled_at && new Date(d.cancelled_at).getTime() > since))) {
    return true;
  }
  const pays = db.prepare("SELECT created_at, status, cancelled_at FROM payments").all();
  if (pays.some((p) => new Date(p.created_at).getTime() > since || (p.status === "cancelled" && p.cancelled_at && new Date(p.cancelled_at).getTime() > since))) {
    return true;
  }
  const moves = db.prepare("SELECT at FROM stock_moves").all();
  return moves.some((m) => new Date(m.at).getTime() > since);
}

// dateOverride (YYYY-MM-DD) lets a catch-up run (src/dayClose.js's
// finishDay(), 'floor' source) summarise a PAST business day instead of
// today — the "TODAY"/"STOCK" sections below are genuinely reconstructable
// for a past day since documents/payments/stock_moves are immutable and
// timestamped. position()/outstanding()/health() are deliberately NOT
// parameterised — they're "as of now" snapshots (current stock qty, current
// unpaid total, last backup), not a fact recorded per day, so a catch-up
// summary reports today's position alongside yesterday's activity. That's
// correct, not a bug: there is no stored "stock level as of end of day N" to
// reconstruct without new event-sourcing machinery this feature doesn't need.
function buildSummary(dateOverride) {
  const today = dateOverride || shared.todayISO();
  const bills = billsToday(today);
  const payments = paymentsToday(today);
  return {
    date: today,
    bills,
    payments,
    refunds: refundsToday(today),
    unpaid: unpaidToday(bills.docs),
    stock: stockToday(today),
    // Realised margin on goods sold on this date. Genuinely reconstructable
    // for a past date, like the TODAY/STOCK sections above and unlike
    // position()/outstanding()/health() below — document_lines and their
    // cost_at_sale snapshots are immutable.
    margin: marginForDay(today),
    position: stockPosition(),
    owed: outstanding(),
    health: health(),
  };
}

function formatDateLong(iso) {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

function fmtTimestamp(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return (
    d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) +
    ", " +
    d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })
  );
}

// Distinguishing text for the rare day that gets more than one summary
// email, or one that's catching up on a gap — see src/dayClose.js and
// src/scheduler.js. The recipients read these and must never have to
// work out which is authoritative, so this is deliberately blunt rather
// than subtle. marker is null for the ordinary, single-email case (the
// large majority of days, including every plain 20:00 send) — no extra
// text at all then.
//   { kind: 'final', supersedesAt }         — the desk sidebar's "Finish
//     for the day" button, sent after the 20:00 email already went out
//     today AND something happened after it. Labels the EXCEPTION, not
//     the norm (14 Aug 2026 relabelling — a plain 20:00 email used to
//     always carry an "INTERIM" caveat about a follow-up that, most
//     evenings, never came; now only this rarer second email carries any
//     marker at all, and it names the earlier email by the time it was
//     sent rather than calling it "the INTERIM summary").
//   { kind: 'gap', gapDates }               — a startup catch-up covering a
//     date that had real activity after one or more preceding empty dates
//     (Sundays, a festival closure) — names the empty dates so silence
//     never reads as ambiguous with a breakage.
function markerText(marker) {
  if (!marker) return "";
  if (marker.kind === "final") {
    return `This is the FINAL summary for today, sent after closing. It supersedes the summary already emailed earlier today at ${fmtTimestamp(marker.supersedesAt)}, and covers the whole day.`;
  }
  if (marker.kind === "gap" && marker.gapDates && marker.gapDates.length) {
    const list = marker.gapDates
      .slice()
      .reverse()
      .map((d) => formatDateLong(d))
      .join("; ");
    return `No billing, payment or stock activity to report for: ${list} — the shop appears to have been closed ${marker.gapDates.length === 1 ? "that day" : "those days"}.`;
  }
  return "";
}

// Plain text, phone-readable: short lines, no table that needs horizontal
// scrolling (build plan Phase 6 spec, section 5). attachmentNote describes
// whether the nightly backup is riding along on this specific email, in
// plain language — not a filename or a technical status code. marker (see
// markerText() above) is optional and only present on the rare day this
// isn't the one, ordinary summary for its date.
function formatSummaryText(s, attachmentNote, marker) {
  const rp = shared.inr;
  const lines = [];
  lines.push(`COUNTER DESK — Daily Summary`);
  lines.push(formatDateLong(s.date));
  lines.push("");

  const mt = markerText(marker);
  if (mt) {
    lines.push(mt);
    lines.push("");
  }

  lines.push("TODAY");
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
  lines.push(
    s.unpaid.count
      ? `Left unpaid today: ${s.unpaid.count} bill${s.unpaid.count === 1 ? "" : "s"}, Rs ${rp(s.unpaid.value)}`
      : "Left unpaid today: none — everything billed today was paid in full"
  );
  if (s.refunds.count) {
    lines.push(
      `Bills cancelled today that had a payment: ${s.refunds.count} — Rs ${rp(s.refunds.total)} (refund may be owed)`
    );
    s.refunds.rows.forEach((r) => {
      lines.push(
        `  ${r.party_name || "(no name on file)"} — Rs ${rp(r.amount)} (${MODE_LABELS[r.mode] || r.mode}) — ${KIND_LABELS[r.kind]} ${r.number}`
      );
    });
  } else {
    lines.push("Bills cancelled today that had a payment: none");
  }
  lines.push("");

  // Realised margin on today's goods, from src/margin.js — the same call the
  // Summary tab and the Price history tab's "Realised margin" card make, so
  // three surfaces and this email can never show different numbers.
  //
  // The wording is fixed by decision (18 Aug 2026): value of goods sold,
  // cost of those goods, difference. Never the word "profit", and never a
  // verdict on whether the day went well — this is margin on goods sold, it
  // carries no rent, no wages, no electricity, and saying otherwise to the
  // people reading it on a phone at 8pm would be wrong. Revenue is before
  // tax and after discount, which is what makes it comparable to
  // cost_at_sale; documents.total would not be, since it is GST-inclusive on
  // a tax invoice.
  lines.push("TODAY'S MARGIN");
  const m = s.margin;
  if (!m.documents || !m.units) {
    lines.push("No goods with a landing price were billed today, so there is nothing to measure.");
  } else if (!m.reconciled) {
    // The per-line revenue allocation disagreed with the figure stored on the
    // bill when it was saved. Say so plainly rather than print a number that
    // cannot be trusted — see src/margin.js for what the check is and why.
    lines.push(
      `Today's margin could not be checked against ${m.reconcileFailures.length} of the saved bills, so it is not shown. The bills themselves are fine — this needs looking at in the app.`
    );
  } else {
    lines.push(`Value of goods sold: Rs ${rp(m.revenue)} (before tax, after discount)`);
    // Both figures, every day, indented under the total they split — the
    // same shape the per-mode payment breakdown above already uses. An
    // estimate is not a tax invoice and the split is worth watching in its
    // own right: on 23 Aug 2026 only 6.2% of all revenue ever billed had
    // been on tax invoices. A proforma, if one is ever issued, falls under
    // "On tax invoices" — it carries the same GST breakup as a tax invoice
    // and src/margin.js groups the two together. Math.max guards the
    // subtraction: on an all-estimates day the two accumulate to the same
    // float and a -1e-12 residue would print as "-0".
    lines.push(`  On estimates: Rs ${rp(m.estimates.revenue)}`);
    lines.push(`  On tax invoices: Rs ${rp(Math.max(0, m.revenue - m.estimates.revenue))}`);
    lines.push(`Cost of those goods: Rs ${rp(m.cost)}`);
    lines.push(`Difference: Rs ${rp(m.margin)} (${m.marginPct.toFixed(1)}%)`);
    // Stated either way, like "Left unpaid today" above: silence about a
    // gap reads the same as no gap, and this one changes what the figures
    // above mean.
    if (m.unmeasured.lines) {
      const one = m.unmeasured.lines === 1;
      lines.push(
        `${m.unmeasured.lines} line${one ? "" : "s"} worth Rs ${rp(m.unmeasured.revenue)} ${one ? "has" : "have"} no landing price on record and ${one ? "is" : "are"} not counted above.`
      );
    } else {
      lines.push("Every line billed today has a landing price on record.");
    }
  }
  lines.push("");

  lines.push("STOCK");
  lines.push(`Units sold today: ${rp(s.margin.units + s.margin.unmeasured.units)}`);
  if (s.stock.adjustments.length) {
    lines.push("Manual adjustments today:");
    s.stock.adjustments.forEach((a) => {
      lines.push(`  ${a.description}: ${a.delta > 0 ? "+" : ""}${a.delta} (${a.kindLabel})${a.note ? " — " + a.note : ""}`);
    });
  } else {
    lines.push("Manual adjustments today: none");
  }
  lines.push(`Current stock: ${rp(s.position.units)} units, Rs ${rp(s.position.value)} at landing price`);
  lines.push("");

  lines.push("MONEY OWED TO US");
  lines.push(`Total outstanding: Rs ${rp(s.owed.total)} across ${s.owed.count} bill${s.owed.count === 1 ? "" : "s"}`);
  if (s.owed.oldest.length) {
    lines.push("Oldest:");
    s.owed.oldest.forEach((o, i) => {
      lines.push(`  ${i + 1}. ${o.party_name || "(no name on file)"} — Rs ${rp(o.balance)} — ${o.days} day${o.days === 1 ? "" : "s"}`);
    });
  }
  lines.push("");

  lines.push("HEALTH");
  lines.push(s.health.stockOk ? "Stock ledger: consistent" : `Stock ledger: ${s.health.mismatchCount} item(s) do not match their recorded stock moves — check the Summary page`);
  lines.push(
    s.health.lastBackupSuccess
      ? `Last successful backup: ${fmtTimestamp(s.health.lastBackupSuccess.at)}`
      : "Last successful backup: none recorded yet"
  );
  if (attachmentNote) lines.push(attachmentNote);
  lines.push("");
  lines.push("— sent automatically by the Counter Desk app");

  return lines.join("\n");
}

module.exports = {
  buildSummary,
  formatSummaryText,
  localDateOf,
  hasActivity,
  hasActivitySince,
  markerText,
  formatDateLong,
  fmtTimestamp,
  KIND_LABELS,
  MODE_LABELS,
};
