"use strict";
const fs = require("fs");
const path = require("path");
const { db } = require("./db");
const shared = require("./lib/shared");
const { recordOpsEvent } = require("./opsLog");
const { backupsDir } = require("./backupOps");

function dateStamp(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function writeCSV(dir, filename, header, rows) {
  fs.writeFileSync(path.join(dir, filename), shared.toCSV([header, ...rows]), "utf8");
  return rows.length;
}

function exportStock(dir) {
  const rows = db
    .prepare(
      `SELECT id, description, brand, category, hsn, unit, qty, cost, sale, mrp, gst_rate, purchase_year, source_sheet, archived
       FROM items ORDER BY description`
    )
    .all();
  return writeCSV(
    dir,
    "stock.csv",
    ["id", "description", "brand", "category", "hsn", "unit", "qty", "cost", "sale", "mrp", "gst_rate", "purchase_year", "source_sheet", "archived"],
    rows.map((r) => [r.id, r.description, r.brand, r.category, r.hsn, r.unit, r.qty, r.cost, r.sale, r.mrp, r.gst_rate, r.purchase_year, r.source_sheet, r.archived])
  );
}

function exportPriceHistory(dir) {
  const rows = db
    .prepare(
      `SELECT ph.id, ph.item_id, i.description AS item_description, ph.kind, ph.old_value, ph.new_value, ph.changed_at, ph.source, ph.reason, ph.batch_id
       FROM price_history ph LEFT JOIN items i ON i.id = ph.item_id ORDER BY ph.id`
    )
    .all();
  return writeCSV(
    dir,
    "price_history.csv",
    ["id", "item_id", "item_description", "kind", "old_value", "new_value", "changed_at", "source", "reason", "batch_id"],
    rows.map((r) => [r.id, r.item_id, r.item_description, r.kind, r.old_value, r.new_value, r.changed_at, r.source, r.reason, r.batch_id])
  );
}

// One row per document LINE, each carrying its parent document's own fields
// — a single flattened file rather than two joined-by-number files, since
// that is what the spec's export list ("documents with lines") names as one
// item alongside the other four.
function exportDocumentsWithLines(dir) {
  const rows = db
    .prepare(
      `SELECT d.number AS doc_number, d.kind AS doc_kind, d.doc_date, d.party_name, d.party_gstin, d.status, d.total,
              dl.line_no, dl.description, dl.hsn, dl.qty, dl.unit, dl.rate, dl.gst_rate, dl.amount
       FROM document_lines dl JOIN documents d ON d.id = dl.document_id
       ORDER BY d.created_at, dl.line_no`
    )
    .all();
  return writeCSV(
    dir,
    "documents_with_lines.csv",
    ["doc_number", "doc_kind", "doc_date", "party_name", "party_gstin", "status", "total", "line_no", "description", "hsn", "qty", "unit", "rate", "gst_rate", "amount"],
    rows.map((r) => [r.doc_number, r.doc_kind, r.doc_date, r.party_name, r.party_gstin, r.status, r.total, r.line_no, r.description, r.hsn, r.qty, r.unit, r.rate, r.gst_rate, r.amount])
  );
}

function exportPayments(dir) {
  const rows = db
    .prepare(
      `SELECT p.id, d.number AS doc_number, p.amount, p.mode, p.reference, p.received_at, p.note, p.status, p.created_at
       FROM payments p JOIN documents d ON d.id = p.document_id
       ORDER BY p.received_at, p.id`
    )
    .all();
  return writeCSV(
    dir,
    "payments.csv",
    ["id", "doc_number", "amount", "mode", "reference", "received_at", "note", "status", "created_at"],
    rows.map((r) => [r.id, r.doc_number, r.amount, r.mode, r.reference, r.received_at, r.note, r.status, r.created_at])
  );
}

function exportVendorOffers(dir) {
  const rows = db
    .prepare(
      `SELECT o.vendor, o.offer_date, o.offer_pct, o.note AS offer_note, l.description, l.brand, l.category, l.qty, l.cost_at_offer
       FROM vendor_offer_lines l JOIN vendor_offers o ON o.id = l.offer_id
       ORDER BY o.created_at, l.id`
    )
    .all();
  return writeCSV(
    dir,
    "vendor_offers.csv",
    ["vendor", "offer_date", "offer_pct", "offer_note", "description", "brand", "category", "qty", "cost_at_offer"],
    rows.map((r) => [r.vendor, r.offer_date, r.offer_pct, r.offer_note, r.description, r.brand, r.category, r.qty, r.cost_at_offer])
  );
}

// Weekly CSV export (build plan Phase 6 spec, section 4) — stock, price
// history, documents with lines, payments, vendor offers — written into a
// dated subfolder of the same backups destination as the nightly SQLite
// snapshot (OneDrive/iCloud-aware, always outside the repo). Never touches
// the live database beyond reading it.
//
// Confirmed 14 Aug 2026: every export below is a FULL snapshot (no WHERE
// clause scoping to "this week"), not a week-scoped slice — the "weekly"
// part is only the cadence it runs on, via the same generic isDue()/
// mostRecentOccurrence() catch-up scheduler.js uses for backup/email (see
// its WEEKLY schedule). Since the shop laptop is off on Sundays, this
// exports on the Sunday 19:30 slot only in principle; in practice it always
// runs as a Monday catch-up, and does run correctly then. dateStamp(new
// Date()) below is deliberately the ACTUAL EXECUTION moment, not "the
// Sunday it was nominally for" — given the content is a full snapshot as of
// whenever it ran, that's the only timestamp that's actually true; stamping
// it with the nominal Sunday instead would misdescribe a Monday catch-up as
// reflecting Sunday's data. This is not a bug to fix.
async function runWeeklyExport() {
  const outDir = path.join(backupsDir(), "exports", dateStamp(new Date()));
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const counts = {
      stock: exportStock(outDir),
      price_history: exportPriceHistory(outDir),
      documents_with_lines: exportDocumentsWithLines(outDir),
      payments: exportPayments(outDir),
      vendor_offers: exportVendorOffers(outDir),
    };
    recordOpsEvent("weekly_export", "success", outDir);
    return { ok: true, path: outDir, counts };
  } catch (err) {
    recordOpsEvent("weekly_export", "error", err.message || String(err));
    return { ok: false, error: err.message || String(err) };
  }
}

module.exports = { runWeeklyExport };
