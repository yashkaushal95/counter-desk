"use strict";
const { db, nowISO } = require("./db");

const PRICE_KINDS = new Set(["cost", "sale", "mrp"]);

// The only function permitted to write items.cost / items.sale / items.mrp.
// No other code path may UPDATE those columns directly — every change is
// recorded in price_history with the old value, new value, source and reason.
const setPrice = db.transaction(function setPrice(
  itemId,
  kind,
  newValue,
  source,
  reason = null,
  batchId = null
) {
  if (!PRICE_KINDS.has(kind)) {
    throw new Error(`setPrice: invalid kind "${kind}" (must be cost/sale/mrp)`);
  }
  if (!source) throw new Error("setPrice: source is required");

  const row = db
    .prepare(`SELECT ${kind} AS val FROM items WHERE id = ?`)
    .get(itemId);
  if (!row) throw new Error(`setPrice: unknown item ${itemId}`);

  const oldValue = row.val;
  const at = nowISO();

  db.prepare(`UPDATE items SET ${kind} = ?, updated_at = ? WHERE id = ?`).run(
    newValue,
    at,
    itemId
  );
  db.prepare(
    `INSERT INTO price_history (item_id, kind, old_value, new_value, changed_at, source, reason, batch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(itemId, kind, oldValue, newValue, at, source, reason, batchId);

  return { itemId, kind, oldValue, newValue, changedAt: at, batchId };
});

module.exports = { setPrice, PRICE_KINDS };
