"use strict";
const { db } = require("./db");
const { localDateOf } = require("./localDate");

// The ONE computation of realised margin on goods sold, over a local
// calendar date range. Every consumer calls this and nothing recomputes it:
// the daily summary email (src/dailySummary.js), the Summary tab and the
// Price history tab's "Realised margin" card (both via
// GET /api/reports/realised-margin), and the nightly health report
// (Phase 8). If the arithmetic ever
// appears twice in this repository, one of the copies is wrong -- that is
// this codebase's signature defect and it has produced five incidents.
//
// REVENUE BASIS, and why none of the stored columns can be used directly:
//   - documents.total is GST-INCLUSIVE on a tax invoice, and carries the
//     document's round-off. Summing it against cost_at_sale (which is
//     ex-GST) drifts upward as tax invoicing grows.
//   - document_lines.amount is qty x rate: PRE-discount, and GST-inclusive
//     whenever the document's rates were entered inclusive (they always
//     have been -- 0 of 66 live documents were rate-exclusive on 23 Aug
//     2026). GET /api/reports/realised-margin used this until Phase 5 and
//     overstated revenue by 2.75% across all live bills as a result.
//   - documents.taxable IS post-discount and ex-GST -- but it covers every
//     line, including lines with no cost basis. Revenue has to be dropped
//     line by line wherever cost is, or margin is computed against a
//     revenue figure the cost side does not cover.
// So revenue is allocated PER LINE here: qty x rate, scaled by the
// document's discount factor, then GST stripped on a taxed document whose
// rates were inclusive. That is exactly what src/lib/shared.js's totals()
// does at save time, expressed per line instead of per document.
//
// THE GUARD AGAINST THE TWO DRIFTING APART: summing every line of a
// document must reproduce that document's stored `taxable` to within a
// paisa. Checked on every call, not just in a test. When it fails,
// `reconciled` goes false and `reconcileFailures` names the documents --
// a wrong figure is never reported as though it were right. Verified
// against the live database on 23 Aug 2026: 66 of 66 live documents,
// maximum difference 0.000000 rupees, across 23 documents carrying a
// discount.
//
// SCOPE. Live (non-cancelled) documents only, keyed on the LOCAL calendar
// date of created_at -- the same basis src/dailySummary.js's billsToday()
// uses, so the email's "Bills issued" line and its margin block can never
// describe different sets of documents. doc_date was the other candidate
// and is what /api/documents filters on; it has never differed from the
// local created date on any of the 72 documents ever written (checked
// 23 Aug 2026), but it is operator-editable on the bill screen, so this
// deliberately does not depend on the two staying equal.
//
// STOCK MOVES ARE NOT THE BASIS. src/dailySummary.js's stockToday() reads
// stock_moves where kind='sale' and values them at the item's CURRENT cost.
// That basis is wrong twice over: it never subtracts the sale_cancel move a
// cancellation writes, so a bill cancelled the same day keeps its cost in
// the figure while billsToday() drops its revenue; and items.cost moves
// after the sale. Measured on real data, the two bases differed by a wide
// margin on several days -- on the worst, the email reported cost of goods
// sold at more than twice the goods actually sold and kept.

const TAXED_KINDS = new Set(["TAX", "PROFORMA"]);
const RECONCILE_EPSILON = 0.01;

function pct(part, whole) {
  return whole ? (part / whole) * 100 : null;
}

// fromDate / toDate are YYYY-MM-DD local calendar dates, both INCLUSIVE.
// Either may be null or omitted for an unbounded end.
function marginForRange(fromDate, toDate) {
  const from = fromDate || null;
  const to = toDate || null;

  const docs = db
    .prepare(
      `SELECT id, kind, number, rate_inclusive, discount_type, discount_value, taxable, created_at
       FROM documents WHERE status = 'live'`
    )
    .all()
    .filter((d) => {
      const day = localDateOf(d.created_at);
      return (!from || day >= from) && (!to || day <= to);
    });

  // One pass for every line in the database, grouped in JS -- same shape as
  // every other per-date helper in src/dailySummary.js, and fine at this
  // app's scale (102 lines on 23 Aug 2026).
  const linesByDoc = new Map();
  db.prepare(
    `SELECT dl.document_id, dl.qty, dl.rate, dl.gst_rate, dl.cost_at_sale, i.category
     FROM document_lines dl LEFT JOIN items i ON i.id = dl.item_id`
  )
    .all()
    .forEach((l) => {
      if (!linesByDoc.has(l.document_id)) linesByDoc.set(l.document_id, []);
      linesByDoc.get(l.document_id).push(l);
    });

  const cats = new Map();
  let units = 0,
    revenue = 0,
    cost = 0,
    estimateRevenue = 0;
  let unmeasuredLines = 0,
    unmeasuredUnits = 0,
    unmeasuredRevenue = 0;
  let taxableMissing = 0;
  const reconcileFailures = [];

  docs.forEach((d) => {
    const lines = linesByDoc.get(d.id) || [];
    const taxed = TAXED_KINDS.has(d.kind);
    const gross = lines.reduce((a, l) => a + Number(l.qty) * Number(l.rate), 0);
    const discountValue = Number(d.discount_value) || 0;
    const discount = d.discount_type === "amount" ? discountValue : (gross * discountValue) / 100;
    const factor = gross ? (gross - discount) / gross : 1;

    let allocated = 0;
    lines.forEach((l) => {
      const charged = Number(l.qty) * Number(l.rate) * factor;
      const exGst = taxed && d.rate_inclusive ? charged / (1 + Number(l.gst_rate) / 100) : charged;
      allocated += exGst;

      // A line with no cost basis is a free-text line, or an item with no
      // landing price on record. Its revenue is excluded alongside its
      // missing cost and reported separately, never counted at 100% margin
      // and never silently dropped.
      if (l.cost_at_sale == null || Number(l.cost_at_sale) === 0) {
        unmeasuredLines++;
        unmeasuredUnits += Number(l.qty);
        unmeasuredRevenue += exGst;
        return;
      }

      const lineCost = Number(l.qty) * Number(l.cost_at_sale);
      units += Number(l.qty);
      revenue += exGst;
      cost += lineCost;
      if (!taxed) estimateRevenue += exGst;

      const key = l.category || "Other";
      if (!cats.has(key)) cats.set(key, { category: key, units: 0, revenue: 0, cost: 0 });
      const c = cats.get(key);
      c.units += Number(l.qty);
      c.revenue += exGst;
      c.cost += lineCost;
    });

    if (d.taxable == null) {
      taxableMissing++;
      return;
    }
    const diff = Math.abs(allocated - Number(d.taxable));
    if (diff > RECONCILE_EPSILON) {
      reconcileFailures.push({
        number: d.number,
        kind: d.kind,
        allocated,
        storedTaxable: Number(d.taxable),
        diff,
      });
    }
  });

  const byCategory = Array.from(cats.values())
    .map((c) => ({ ...c, margin: c.revenue - c.cost, marginPct: pct(c.revenue - c.cost, c.revenue) }))
    .sort((a, b) => b.revenue - a.revenue);

  return {
    from,
    to,
    documents: docs.length,
    units,
    revenue,
    cost,
    margin: revenue - cost,
    marginPct: pct(revenue - cost, revenue),
    byCategory,
    unmeasured: { lines: unmeasuredLines, units: unmeasuredUnits, revenue: unmeasuredRevenue },
    estimates: { revenue: estimateRevenue, pct: pct(estimateRevenue, revenue) },
    reconciled: reconcileFailures.length === 0,
    reconcileFailures,
    taxableMissing,
  };
}

function marginForDay(date) {
  return marginForRange(date, date);
}

module.exports = { marginForRange, marginForDay };
