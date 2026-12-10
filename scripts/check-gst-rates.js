"use strict";
// Reports any item whose gst_rate is not 18 — the confirmed rate for
// everything currently in stock (build plan section 5 / D2, closed 7 Aug
// 2026). The 5% tractor tyre/tube rate is legitimate but nothing in stock
// sits at it today, so a hit here is either a genuine tractor item or a data
// entry slip, and either way it's worth a human look before it reaches a tax
// invoice unnoticed.
const { db } = require("../src/db");

const rows = db
  .prepare(
    `SELECT id, description, brand, category, gst_rate, archived
     FROM items WHERE gst_rate != 18 ORDER BY archived, category, description`
  )
  .all();

if (!rows.length) {
  console.log("check-gst-rates: every item is at 18%. Nothing to report.");
  process.exit(0);
}

console.log(`check-gst-rates: ${rows.length} item(s) not at 18%:\n`);
rows.forEach((r) => {
  console.log(
    `  [${r.gst_rate}%]${r.archived ? " (archived)" : ""} ${r.description}${r.brand ? " — " + r.brand : ""} (${r.category}, ${r.id})`
  );
});
console.log("\nConfirm each one is deliberate (e.g. a tractor tyre/tube at 5%) before it reaches an invoice.");
process.exit(1);
