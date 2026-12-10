"use strict";
const { db, nowISO } = require("./db");
const { ulid } = require("./id");
const { setPrice } = require("./prices");
const { adjustStock } = require("./stock");
const { hsnError } = require("./lib/shared");

// Fields on `items` that are NOT cost/sale/mrp/qty — safe to write with a
// plain UPDATE. cost/sale/mrp go through setPrice(), qty through
// adjustStock(); this list is also the allow-list PATCH /api/items/:id
// enforces so a request body can never sneak an untracked price/qty write
// past those two functions.
const PLAIN_FIELDS = [
  "description",
  "brand",
  "category",
  "hsn",
  "unit",
  "gst_rate",
  "purchase_year",
  "source_sheet",
  "notes",
  "archived",
];

// The only function permitted to INSERT into items. cost/sale/mrp/qty on the
// new row are set via setPrice()/adjustStock() in the same transaction, so
// every item — however it was created — has its price/stock history from
// row one, same as the seed importer.
const createItem = db.transaction(function createItem(fields) {
  if (!fields.description) throw new Error("createItem: description is required");
  if (!fields.category) throw new Error("createItem: category is required");
  const hsnErr = hsnError(fields.hsn);
  if (hsnErr) throw new Error(hsnErr);

  const id = ulid();
  const at = nowISO();

  db.prepare(
    `INSERT INTO items (
       id, description, brand, category, hsn, unit, qty, gst_rate,
       purchase_year, source_sheet, notes, archived, created_at, updated_at
     ) VALUES (
       @id, @description, @brand, @category, @hsn, @unit, 0, @gst_rate,
       @purchase_year, @source_sheet, @notes, 0, @created_at, @updated_at
     )`
  ).run({
    id,
    description: fields.description,
    brand: fields.brand ?? null,
    category: fields.category,
    hsn: fields.hsn ? String(fields.hsn).trim() : null,
    unit: fields.unit ?? "Nos",
    gst_rate: fields.gst_rate ?? 18,
    purchase_year: fields.purchase_year ?? null,
    source_sheet: fields.source_sheet ?? null,
    notes: fields.notes ?? null,
    created_at: at,
    updated_at: at,
  });

  if (fields.cost != null) setPrice(id, "cost", Number(fields.cost), "manual", fields.price_reason || null);
  if (fields.sale != null) setPrice(id, "sale", Number(fields.sale), "manual", fields.price_reason || null);
  if (fields.mrp != null) setPrice(id, "mrp", Number(fields.mrp), "manual", fields.price_reason || null);
  if (fields.qty) adjustStock(id, Number(fields.qty), "adjust", { note: "opening stock (manual entry)" });

  return db.prepare("SELECT * FROM items WHERE id = ?").get(id);
});

// Updates only the untracked fields above. Never touches cost/sale/mrp/qty —
// callers must use setPrice()/adjustStock() for those.
function updateItemFields(id, fields) {
  const item = db.prepare("SELECT id FROM items WHERE id = ?").get(id);
  if (!item) return null;
  if ("hsn" in fields) {
    const hsnErr = hsnError(fields.hsn);
    if (hsnErr) throw new Error(hsnErr);
  }

  const keys = Object.keys(fields).filter((k) => PLAIN_FIELDS.includes(k));
  if (!keys.length) return db.prepare("SELECT * FROM items WHERE id = ?").get(id);

  const set = keys.map((k) => `${k} = @${k}`).join(", ");
  const params = { id };
  keys.forEach((k) => {
    if (k === "archived") params[k] = fields[k] ? 1 : 0;
    else if (k === "hsn") params[k] = fields[k] ? String(fields[k]).trim() : null;
    else params[k] = fields[k];
  });
  params.updated_at = nowISO();

  db.prepare(`UPDATE items SET ${set}, updated_at = @updated_at WHERE id = @id`).run(params);
  return db.prepare("SELECT * FROM items WHERE id = ?").get(id);
}

module.exports = { createItem, updateItemFields, PLAIN_FIELDS };
