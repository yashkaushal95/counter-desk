"use strict";
const { db, nowISO } = require("./db");

// The only function permitted to change items.qty. Every call writes a
// matching stock_moves row, so qty is always reconstructible from the log.
const adjustStock = db.transaction(function adjustStock(
  itemId,
  delta,
  kind,
  { refType = null, refId = null, note = null, at = null } = {}
) {
  const item = db.prepare("SELECT qty FROM items WHERE id = ?").get(itemId);
  if (!item) throw new Error(`adjustStock: unknown item ${itemId}`);

  const when = at || nowISO();
  const balanceAfter = item.qty + delta;

  db.prepare("UPDATE items SET qty = ?, updated_at = ? WHERE id = ?").run(
    balanceAfter,
    when,
    itemId
  );
  db.prepare(
    `INSERT INTO stock_moves (item_id, delta, balance_after, kind, ref_type, ref_id, at, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(itemId, delta, balanceAfter, kind, refType, refId, when, note);

  return balanceAfter;
});

module.exports = { adjustStock };
