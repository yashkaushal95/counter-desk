"use strict";
const { db } = require("./db");
const shared = require("./lib/shared");

// The accountant export (Phase 10). ONE workbook, three sheets, over a date
// range the operator chooses on the Saved Bills tab.
//
// WHY THIS MODULE EXISTS RATHER THAN AN EXTENSION OF src/exportOps.js.
// exportOps.js owns *export files written into the backups folder on a
// schedule*: five full-database CSV snapshots with no WHERE clause anywhere,
// stamped with the execution date, triggered from the Sunday 19:30 scheduler
// slot and from "Run weekly export now". Its own comment says, at length, that
// the full-snapshot property is deliberate and is not a bug to fix. Putting a
// date range on it would break exactly that guarantee. This module owns
// something different -- a range-scoped document produced on demand for a
// person to read -- so exportOps.js is untouched and keeps its ownership.
//
// WHAT IT IS NOT. It does not compute margin, and must never be wired to
// src/margin.js. That engine is built on document_lines.cost_at_sale, the
// landing cost of the goods, and this workbook leaves the building. A margin
// column here would hand the shop's cost prices to a third party.
//
// FILTER SEMANTICS ARE COPIED FROM THE TWO EXPORTS THAT ALREADY SHIP, on
// purpose. GET /api/documents and GET /api/reports/document-lines both scope
// on documents.doc_date inclusive, match `kind` exactly, and match `q` as a
// case-insensitive substring of "<number> <party_name>". The accountant
// workbook, the bills CSV and the line-level CSV are all reachable from the
// same filter bar, so a third filter dialect would mean three files from one
// screen covering three different sets. There is one dialect and this is it.
//
// CANCELLED DOCUMENTS ARE INCLUDED, with a Status column, in Bills and Lines.
// That is the rule /api/reports/document-lines already states: in a report
// meant to replace the bill books, a cancelled bill has to be visible and
// marked, exactly as a spoiled counterfoil is. The Summary sheet is LIVE ONLY
// -- a tax summary that included cancelled invoices would be wrong -- and it
// says so on its own face, because a figure that describes a different set
// from the rows near it is how a report stops being trusted (Phase 7b).

const DEFAULT_FILENAME_STEM = "desk-accountant";

// Reconciliation tolerance, in rupees. Matches the epsilon
// /api/reports/outstanding-balances and src/healthReport.js already use for
// "is this settled", rather than payments.js's tighter 0.004, because this is
// a display-level agreement check across two computations of the same figure,
// not a guard that blocks a write.
const RECONCILE_EPSILON = 0.01;

// A document is taxed if it actually carries tax, read from the stored
// columns -- not inferred from kind. Measured 31 Aug 2026 on the live
// database: all 117 estimates carry cgst/sgst/igst NULL and all 6 tax
// invoices carry values, so kind would give the same answer today. The stored
// columns are used anyway because they are the thing the workbook prints, and
// a document whose kind and tax columns disagreed would otherwise print a
// GST split under a heading saying it has none.
function isTaxed(doc) {
  return doc.cgst != null || doc.sgst != null || doc.igst != null;
}

// NULL in a tax column means zero rupees of that tax, and this is evidence
// rather than an assumption: the 31 Aug survey checked
// taxable + cgst + sgst + igst + other + round_off == total on all 123
// documents reading NULL as 0, and the identity closed on every one of them
// (max |difference| 9.09e-13, float noise). A money column is printed as 0.00
// rather than left blank because a blank money cell reads as "not known",
// which is a different and wrong claim.
function money(v) {
  return v == null ? 0 : Number(v);
}

function whereClause({ kind, from, to }) {
  let sql = " WHERE 1 = 1";
  const params = [];
  if (kind) {
    sql += " AND d.kind = ?";
    params.push(kind);
  }
  if (from) {
    sql += " AND d.doc_date >= ?";
    params.push(from);
  }
  if (to) {
    sql += " AND d.doc_date <= ?";
    params.push(to);
  }
  return { sql, params };
}

function matchesQuery(d, ql) {
  if (!ql) return true;
  return `${d.number} ${d.party_name || ""}`.toLowerCase().includes(ql);
}

// Ordered oldest first, which is the order a bill book runs in and the order
// an accountant reads a period in. The two CSV exports order newest first
// because they mirror the on-screen list; this file is not the screen.
function fetchDocuments(filters) {
  const { sql, params } = whereClause(filters);
  const rows = db
    .prepare(
      `SELECT d.id, d.kind, d.number, d.fy, d.doc_date, d.party_name, d.party_gstin,
              d.party_state, d.party_state_code, d.place_of_supply,
              d.rate_inclusive, d.interstate, d.discount_type, d.discount_value, d.discount_pct,
              d.subtotal, d.taxable, d.cgst, d.sgst, d.igst, d.other, d.round_off, d.total,
              d.status, d.note, d.created_at
       FROM documents d${sql}
       ORDER BY d.doc_date ASC, d.created_at ASC`
    )
    .all(...params);
  const ql = String(filters.q || "").trim().toLowerCase();
  return rows.filter((d) => matchesQuery(d, ql));
}

function fetchLines(documentIds) {
  if (!documentIds.length) return new Map();
  // Chunked so a wide range cannot exceed SQLite's parameter limit. 999 is
  // the historical SQLITE_MAX_VARIABLE_NUMBER; staying under it costs nothing
  // and removes a failure that would only appear on a large date range,
  // which is the range nobody tests by hand.
  const byDoc = new Map();
  for (let i = 0; i < documentIds.length; i += 500) {
    const chunk = documentIds.slice(i, i + 500);
    const marks = chunk.map(() => "?").join(",");
    db.prepare(
      `SELECT document_id, line_no, description, hsn, unit, qty, rate, gst_rate, amount
       FROM document_lines WHERE document_id IN (${marks}) ORDER BY document_id, line_no`
    )
      .all(...chunk)
      .forEach((l) => {
        if (!byDoc.has(l.document_id)) byDoc.set(l.document_id, []);
        byDoc.get(l.document_id).push(l);
      });
  }
  return byDoc;
}

// The discount in rupees is NOT stored -- documents keeps discount_type and
// discount_value, the raw thing the operator typed. It is recomputed here by
// asking shared.totals(), which is the single owner of that arithmetic and is
// the same function the browser used to produce the stored figures in the
// first place. A second copy of the "pct of gross, or a flat amount" rule is
// the defect this codebase has produced seven times.
//
// Asking shared.totals() also yields a free reconciliation: the recomputed
// taxable and total are compared against what is stored, on every request
// rather than only in a test, which is the posture src/margin.js takes with
// `reconciled`. A false here means the stored figures and the shared library
// disagree about a real document, and the workbook says so on its own face
// rather than printing a number nobody can stand behind.
// What the operator actually typed into the discount box, as one string a
// person can read: "Rs 50" or "5%", blank when there was no discount.
//
// It is ONE text column rather than the stored pair, because the pair cannot
// be formatted honestly: documents.discount_value holds a rupee amount on some
// rows and a percentage on others, so any number format applied to that column
// is wrong for half the sheet -- a 5% discount displayed under a currency
// format reads as five rupees. The computed rupee figure lives in its own
// column beside this one and is the summable one.
function discountEntered(doc) {
  const v = money(doc.discount_value);
  if (!v) return "";
  return doc.discount_type === "amount" ? `Rs ${v}` : `${v}%`;
}

// Blank rather than "No" on a document that carries no tax at all. Interstate
// against intrastate is the thing that decides IGST against CGST+SGST, so on
// an estimate -- which has no GST line of any kind -- printing "No" states a
// tax treatment that does not exist. All 117 estimates measured on 31 Aug
// carry cgst/sgst/igst NULL.
function interstateLabel(doc) {
  if (!isTaxed(doc)) return "";
  return doc.interstate ? "Yes" : "No";
}

function recompute(doc, lines) {
  const t = shared.totals({
    lines: lines.map((l) => ({ qty: l.qty, rate: l.rate, gst_rate: l.gst_rate })),
    discount_type: doc.discount_type,
    discount_value: doc.discount_value,
    discount_pct: doc.discount_pct,
    taxed: isTaxed(doc),
    rate_inclusive: !!doc.rate_inclusive,
    round: true,
  });
  const taxableOk = Math.abs(t.taxable - money(doc.taxable)) <= RECONCILE_EPSILON;
  const totalOk = Math.abs(t.total - money(doc.total)) <= RECONCILE_EPSILON;
  return { discount: t.disc, gross: t.gross, reconciled: taxableOk && totalOk };
}

function buildExport(filters = {}) {
  const range = {
    from: filters.from || null,
    to: filters.to || null,
    kind: filters.kind || null,
    q: filters.q ? String(filters.q).trim() : null,
  };
  const docs = fetchDocuments(range);
  const linesByDoc = fetchLines(docs.map((d) => d.id));

  const bills = [];
  const lines = [];
  const unreconciled = [];

  docs.forEach((d) => {
    const dl = linesByDoc.get(d.id) || [];
    const r = recompute(d, dl);
    if (!r.reconciled) unreconciled.push(d.number);
    const live = d.status !== "cancelled";
    bills.push({
      number: d.number,
      doc_date: d.doc_date,
      kind: d.kind,
      kind_label: shared.kindLabel(d.kind),
      status: live ? "Live" : "Cancelled",
      live,
      party_name: d.party_name || "",
      party_gstin: d.party_gstin || "",
      place_of_supply: d.place_of_supply || "",
      interstate: interstateLabel(d),
      line_count: dl.length,
      subtotal: money(d.subtotal),
      discount_entered: discountEntered(d),
      discount: r.discount,
      taxable: money(d.taxable),
      cgst: money(d.cgst),
      sgst: money(d.sgst),
      igst: money(d.igst),
      other: money(d.other),
      round_off: money(d.round_off),
      total: money(d.total),
      note: d.note || "",
      reconciled: r.reconciled,
    });
    dl.forEach((l) => {
      lines.push({
        number: d.number,
        doc_date: d.doc_date,
        kind_label: shared.kindLabel(d.kind),
        status: live ? "Live" : "Cancelled",
        live,
        party_name: d.party_name || "",
        line_no: l.line_no,
        description: l.description || "",
        hsn: l.hsn == null ? "" : String(l.hsn).trim(),
        qty: Number(l.qty) || 0,
        unit: l.unit || "",
        rate: Number(l.rate) || 0,
        gst_rate: Number(l.gst_rate) || 0,
        amount: Number(l.amount) || 0,
      });
    });
  });

  return {
    range,
    bills,
    lines,
    summary: summarise(bills),
    hsn: hsnSummary(lines),
    totals: {
      shown: totalBills(bills),
      live: totalBills(bills.filter((b) => b.live)),
    },
    counts: {
      bills: bills.length,
      lines: lines.length,
      billsLive: bills.filter((b) => b.live).length,
      billsCancelled: bills.filter((b) => !b.live).length,
      linesLive: lines.filter((l) => l.live).length,
    },
    reconciled: unreconciled.length === 0,
    unreconciled,
  };
}

const MONEY_FIELDS = ["subtotal", "discount", "taxable", "cgst", "sgst", "igst", "other", "round_off", "total"];

// Accumulates in one pass in the rows' own order, so each running total
// receives exactly the values in exactly the order the sheet shows them.
// Floating-point addition is not associative and "near enough" is not the
// same number (the reasoning categoryTotals() was extracted under, Phase 7).
function totalBills(rows) {
  const out = { documents: rows.length };
  MONEY_FIELDS.forEach((f) => (out[f] = 0));
  rows.forEach((r) => MONEY_FIELDS.forEach((f) => (out[f] += r[f])));
  return out;
}

// LIVE DOCUMENTS ONLY, grouped by kind and by whether the supply is
// interstate -- which is what decides CGST+SGST against IGST. Every figure is
// a stored column summed; nothing is allocated per line, because a per-line
// tax split is not stored and deriving one would be a second implementation
// of the arithmetic that produced these very columns.
function summarise(bills) {
  const groups = new Map();
  bills
    .filter((b) => b.live)
    .forEach((b) => {
      const key = `${b.kind}|${b.interstate}`;
      if (!groups.has(key)) {
        groups.set(key, { kind: b.kind, kind_label: b.kind_label, interstate: b.interstate, documents: 0, ...Object.fromEntries(MONEY_FIELDS.map((f) => [f, 0])) });
      }
      const g = groups.get(key);
      g.documents += 1;
      MONEY_FIELDS.forEach((f) => (g[f] += b[f]));
    });
  return [...groups.values()].sort((a, b) => (a.kind_label === b.kind_label ? a.interstate.localeCompare(b.interstate) : a.kind_label.localeCompare(b.kind_label)));
}

// LIVE LINES ONLY. Reports lines, quantity and amount per HSN code -- and
// deliberately no tax split, because document_lines stores gst_rate and
// amount but no per-line taxable or tax, and inventing one is not on.
// The rollup column exists because the live data carries both 4-digit and
// 8-digit codes (measured 31 Aug: 4011, 4013, 2710, 84818090, 28530010), and
// a summary that lists an 8-digit tariff item beside a 4-digit heading cannot
// be totalled by chapter. shared.hsnRollup() is the single owner of that
// truncation. A line with no HSN gets its own row rather than being dropped:
// 4 of 172 lines carry none, and a summary that silently omitted them would
// not foot against the Lines sheet.
const NO_HSN = "(no HSN)";
function hsnSummary(lines) {
  const groups = new Map();
  lines
    .filter((l) => l.live)
    .forEach((l) => {
      const code = l.hsn || NO_HSN;
      if (!groups.has(code)) {
        groups.set(code, {
          hsn: code,
          rollup: code === NO_HSN ? "" : shared.hsnRollup(code, 4),
          lines: 0,
          qty: 0,
          amount: 0,
        });
      }
      const g = groups.get(code);
      g.lines += 1;
      g.qty += l.qty;
      g.amount += l.amount;
    });
  return [...groups.values()].sort((a, b) => {
    if (a.hsn === NO_HSN) return 1;
    if (b.hsn === NO_HSN) return -1;
    return b.amount - a.amount;
  });
}

function rangeSentence(range, counts) {
  const period =
    range.from && range.to
      ? `${shared.dmy(range.from)} to ${shared.dmy(range.to)}`
      : range.from
        ? `from ${shared.dmy(range.from)} onwards`
        : range.to
          ? `up to ${shared.dmy(range.to)}`
          : "all dates";
  const kinds = range.kind ? shared.kindLabel(range.kind) + "s only" : "estimates, tax invoices and proforma invoices";
  const search = range.q ? ` · matching "${range.q}"` : "";
  return `${period} · ${kinds}${search} · ${counts.bills} bills (${counts.billsLive} live, ${counts.billsCancelled} cancelled), ${counts.lines} lines`;
}

function filenameFor(range) {
  const part = range.from && range.to ? `${range.from}-to-${range.to}` : range.from ? `from-${range.from}` : range.to ? `to-${range.to}` : "all";
  return `${DEFAULT_FILENAME_STEM}-${part}.xlsx`;
}

const MONEY_FMT = "#,##0.00";
const HEAD_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFEFEF" } };

// ---------------------------------------------------------------------------
// STYLING RULES, REWRITTEN AFTER THE FIRST BUILD MADE EXCEL HANG (1 Sep 2026).
//
// The first version merged each sheet's title and subtitle across every column,
// wrapped the Note column, and set number formats at COLUMN level. Three things
// went wrong and they compounded:
//
//   * exceljs applies a column-level style to every cell in that column,
//     INCLUDING cells already written. setWidths()/moneyCols()/the wrapText line
//     all ran after addTitle(), so the merged title banners ended up carrying
//     wrapText AND the currency format -- measured on the shipped file: A1 and
//     A2 of the Bills sheet had wrapText="1" and numFmtId="4", confirmed by
//     openpyxl, an implementation unrelated to the one that wrote them.
//   * NO row carried an explicit height, so Excel had to auto-fit every one.
//   * Auto-fitting a MERGED wrapped cell is the pathological case. The Bills
//     banner was one merged range 283 character-widths across, and 166 cells on
//     that sheet carried a wrapText style against 0 on the other two -- which is
//     also the only sheet that misbehaved.
//
// So this file now produces a plain data workbook:
//
//   NO merged cells anywhere. A title in A1 with empty cells beside it spills
//   rightwards on its own, which looks near-identical and costs nothing.
//   NO wrapText anywhere. A long note is still whole in its cell.
//   Number formats are set PER CELL on data rows, never per column, so nothing
//   can bleed onto a title row or a text column.
//   EVERY row gets an explicit height, so Excel never auto-fits at all. Only
//   wrapped text triggers auto-fit and there is none left -- this removes the
//   whole class rather than the one instance, and costs one attribute per row.
//
// The frozen header pane is KEPT. It was considered for removal and that would
// have been superstition rather than engineering: a frozen pane is ordinary in
// every spreadsheet, and with no merge and no wrap above it there is nothing
// left for it to interact with.
//
// DO NOT reintroduce mergeCells, wrapText, or a column-level numFmt here. The
// harness asserts against all three directly in the generated XML, and reads
// the file back with a library that did not write it.
// ---------------------------------------------------------------------------
const ROW_H = 15; // Excel's default single-line height at 11pt
const TITLE_H = 18;

function styleHeader(row) {
  row.font = { bold: true };
  row.eachCell((c) => {
    c.fill = HEAD_FILL;
    c.border = { bottom: { style: "thin", color: { argb: "FF999999" } } };
  });
}

// Every row in this workbook is added through here, so none can be left
// without a height by accident.
function addRow(sheet, values, height) {
  const r = sheet.addRow(values);
  r.height = height || ROW_H;
  return r;
}

function addTitle(sheet, title, subtitle) {
  const t = addRow(sheet, [title], TITLE_H);
  t.font = { bold: true, size: 13 };
  const s = addRow(sheet, [subtitle]);
  s.font = { italic: true, color: { argb: "FF666666" } };
  addRow(sheet, []);
}

// Column widths come from the longest values actually measured in the live
// data on 31 Aug 2026 -- line description 88 characters, party name 25,
// document number 15, note 150 -- rather than from guesses, capped so one
// 150-character note does not make a column wider than a screen.
//
// Width is the ONLY thing set at column level. A column `style` is what bled
// onto the title rows in the first build; setting `.width` alone writes a
// <col> element with no style attribute at all, which the harness asserts.
function setWidths(sheet, widths) {
  widths.forEach((w, i) => (sheet.getColumn(i + 1).width = w));
}

// Per CELL, on one row, never per column.
function moneyCells(row, indexes) {
  indexes.forEach((i) => (row.getCell(i).numFmt = MONEY_FMT));
}

async function writeWorkbook(data, stream, ExcelJS) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Counter Desk";
  wb.created = new Date();

  const caveat = data.reconciled
    ? ""
    : `  ***  ${data.unreconciled.length} document(s) did not reconcile: ${data.unreconciled.slice(0, 10).join(", ")}  ***`;

  /* ---------------- Sheet 1: Bills ---------------- */
  const b = wb.addWorksheet("Bills");
  // documents.payment_mode is deliberately NOT a column. It is an invoice
  // field, not the payment record: a bill paid half in cash and half by UPI is
  // TWO rows in `payments`, one per mode (the Phase 4 contract), and printing
  // one document-level string beside the money would state how a bill was
  // settled using a field that cannot represent a split. The accountant's
  // figures do not need it and a wrong answer is worse than no column.
  const bHead = [
    "Number", "Date", "Type", "Status", "Party name", "Party GSTIN", "Place of supply",
    "Interstate", "Lines", "Subtotal", "Discount entered", "Discount", "Taxable value",
    "CGST", "SGST", "IGST", "Other", "Round off", "Total", "Note",
  ];
  const B_MONEY = [10, 12, 13, 14, 15, 16, 17, 18, 19];
  addTitle(b, "Counter Desk — bills", rangeSentence(data.range, data.counts) + caveat);
  styleHeader(addRow(b, bHead));
  data.bills.forEach((r) => {
    const row = addRow(b, [
      r.number, shared.dmy(r.doc_date), r.kind_label, r.status, r.party_name, r.party_gstin,
      r.place_of_supply, r.interstate, r.line_count, r.subtotal, r.discount_entered,
      r.discount, r.taxable, r.cgst, r.sgst, r.igst, r.other, r.round_off, r.total, r.note,
    ]);
    moneyCells(row, B_MONEY);
    if (!r.live) row.font = { color: { argb: "FF999999" }, strike: true };
  });
  addRow(b, []);
  // A total that does not total the rows above it is how a report stops being
  // trusted (Phase 7b, found on first real use). Both rows below sum
  // rows that are actually on this sheet, and each says which set it covers.
  // The label sits in the first column, where the eye starts on a total row.
  const bTotal = addRow(b, ["Total, all rows shown", "", "", "", "", "", "", "", "", data.totals.shown.subtotal, "", data.totals.shown.discount, data.totals.shown.taxable, data.totals.shown.cgst, data.totals.shown.sgst, data.totals.shown.igst, data.totals.shown.other, data.totals.shown.round_off, data.totals.shown.total, ""]);
  bTotal.font = { bold: true };
  moneyCells(bTotal, B_MONEY);
  const bLive = addRow(b, ["of which live", "", "", "", "", "", "", "", "", data.totals.live.subtotal, "", data.totals.live.discount, data.totals.live.taxable, data.totals.live.cgst, data.totals.live.sgst, data.totals.live.igst, data.totals.live.other, data.totals.live.round_off, data.totals.live.total, ""]);
  bLive.font = { bold: true, color: { argb: "FF444444" } };
  moneyCells(bLive, B_MONEY);
  setWidths(b, [16, 12, 15, 11, 26, 18, 16, 10, 7, 12, 14, 11, 14, 10, 10, 10, 9, 10, 12, 40]);
  // A note containing a newline keeps it -- the character is in the cell and
  // survives a copy out. It is NOT wrapped: wrapping forces Excel to auto-fit
  // the row, which is the behaviour that made the first build unusable.
  b.views = [{ state: "frozen", ySplit: 4 }];

  /* ---------------- Sheet 2: Lines ---------------- */
  const l = wb.addWorksheet("Lines");
  const lHead = ["Number", "Date", "Type", "Status", "Party name", "Line", "Particulars", "HSN", "Qty", "Unit", "Rate", "GST %", "Amount"];
  addTitle(
    l,
    "Counter Desk — every line of every bill",
    // Stated explicitly because the two sheets deliberately do NOT tie on the
    // same column: Amount here is qty x rate, before discount and inclusive
    // of GST where rates are inclusive, so it foots to the Bills sheet's
    // Subtotal and NOT to its Taxable value. Verified on the live data
    // 31 Aug 2026: SUM(document_lines.amount) equalled documents.subtotal on
    // all 123 documents, maximum difference 0.
    rangeSentence(data.range, data.counts) + "  ·  Amount is quantity x rate, before discount — it totals to the Bills sheet's Subtotal, not to its Taxable value"
  );
  const L_MONEY = [11, 13];
  styleHeader(addRow(l, lHead));
  data.lines.forEach((r) => {
    const row = addRow(l, [r.number, shared.dmy(r.doc_date), r.kind_label, r.status, r.party_name, r.line_no, r.description, r.hsn, r.qty, r.unit, r.rate, r.gst_rate, r.amount]);
    moneyCells(row, L_MONEY);
    if (!r.live) row.font = { color: { argb: "FF999999" }, strike: true };
  });
  addRow(l, []);
  const lQty = data.lines.reduce((a, r) => a + r.qty, 0);
  const lAmt = data.lines.reduce((a, r) => a + r.amount, 0);
  const lTotal = addRow(l, ["", "", "", "", "", "", "Total, all rows shown", "", lQty, "", "", "", lAmt]);
  lTotal.font = { bold: true };
  moneyCells(lTotal, L_MONEY);
  setWidths(l, [16, 12, 15, 11, 26, 6, 60, 12, 8, 8, 12, 8, 14]);
  l.views = [{ state: "frozen", ySplit: 4 }];

  /* ---------------- Sheet 3: Summary ---------------- */
  const s = wb.addWorksheet("Summary");
  const sHead = ["Type", "Interstate", "Documents", "Subtotal", "Discount", "Taxable value", "CGST", "SGST", "IGST", "Other", "Round off", "Total"];
  addTitle(s, "Counter Desk — summary", rangeSentence(data.range, data.counts) + "  ·  LIVE DOCUMENTS ONLY — cancelled bills appear on the Bills and Lines sheets but are excluded here");
  const S_MONEY = [4, 5, 6, 7, 8, 9, 10, 11, 12];
  styleHeader(addRow(s, sHead));
  data.summary.forEach((g) => moneyCells(addRow(s, [g.kind_label, g.interstate, g.documents, g.subtotal, g.discount, g.taxable, g.cgst, g.sgst, g.igst, g.other, g.round_off, g.total]), S_MONEY));
  const sTotal = addRow(s, ["Total, live", "", data.totals.live.documents, data.totals.live.subtotal, data.totals.live.discount, data.totals.live.taxable, data.totals.live.cgst, data.totals.live.sgst, data.totals.live.igst, data.totals.live.other, data.totals.live.round_off, data.totals.live.total]);
  sTotal.font = { bold: true };
  moneyCells(sTotal, S_MONEY);
  setWidths(s, [16, 10, 11, 13, 11, 14, 11, 11, 11, 10, 10, 13]);

  addRow(s, []);
  addRow(s, []);
  const hHead = ["HSN", "HSN (4-digit)", "Lines", "Qty", "Amount"];
  const hTitle = addRow(s, ["By HSN — live lines only"]);
  hTitle.font = { bold: true, size: 12 };
  styleHeader(addRow(s, hHead));
  // This block shares a column grid with the block above it. Both are now
  // formatted per cell, so neither can inherit the other's format -- which is
  // what the first build relied on by luck.
  const fmtHsnRow = (row) => {
    row.getCell(3).numFmt = "0";
    row.getCell(4).numFmt = MONEY_FMT;
    row.getCell(5).numFmt = MONEY_FMT;
  };
  data.hsn.forEach((h) => fmtHsnRow(addRow(s, [h.hsn, h.rollup, h.lines, h.qty, h.amount])));
  const hQty = data.hsn.reduce((a, h) => a + h.qty, 0);
  const hAmt = data.hsn.reduce((a, h) => a + h.amount, 0);
  const hTotal = addRow(s, ["Total, live lines", "", data.counts.linesLive, hQty, hAmt]);
  hTotal.font = { bold: true };
  fmtHsnRow(hTotal);

  await wb.xlsx.write(stream);
  return { sheets: ["Bills", "Lines", "Summary"] };
}

module.exports = { buildExport, writeWorkbook, filenameFor, rangeSentence, RECONCILE_EPSILON, NO_HSN };
