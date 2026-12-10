"use strict";
const { db } = require("./db");

// Every item's qty must equal the sum of its own stock_moves — that's the
// whole point of adjustStock() always writing a matching row (src/stock.js).
// This checks the invariant actually holds, rather than trusting it does —
// see build-log.md's 11 Aug 2026 entry, where a one-off purge script broke
// it for one item by deleting a stock_moves row without removing its own
// compensating correction. 1e-6 tolerance absorbs REAL-column summation
// noise, nothing else — a real mismatch here is always at least a whole
// unit, orders of magnitude bigger.
const TOLERANCE = 1e-6;

function checkStock() {
  const items = db.prepare("SELECT id, description, brand, qty, archived FROM items").all();
  const sums = db.prepare("SELECT item_id, SUM(delta) AS s FROM stock_moves GROUP BY item_id").all();
  const sumByItem = new Map(sums.map((r) => [r.item_id, r.s]));

  const mismatches = [];
  let liveCount = 0;
  let archivedCount = 0;
  for (const it of items) {
    if (it.archived) archivedCount++;
    else liveCount++;
    const moveSum = sumByItem.get(it.id) || 0;
    const diff = it.qty - moveSum;
    if (Math.abs(diff) > TOLERANCE) {
      mismatches.push({
        id: it.id,
        description: it.description,
        brand: it.brand,
        qty: it.qty,
        moveSum,
        diff,
      });
    }
  }
  // liveCount/archivedCount split (feedback pass, 11 Aug 2026) — the Stock
  // page header only ever counts live items, so this check's totalItems
  // alone (which includes archived) made "289 vs 288" look like a
  // discrepancy when it wasn't. See scripts/check-stock.js for where this
  // is stated explicitly.
  return { totalItems: items.length, liveCount, archivedCount, mismatches };
}

module.exports = { checkStock };
