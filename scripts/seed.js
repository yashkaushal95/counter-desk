"use strict";
// npm run seed: loads MADE-UP demo stock into an empty database.
//
// The original seed read the shop's own price-list spreadsheets. Those are not
// part of this public copy, so this script carries a small synthetic
// inventory instead: every item, brand and price below is invented. It goes
// through the same single writers the app itself uses -- createItem() inserts
// the row, setPrice() records each price with a price_history row, and
// adjustStock() records the opening quantity with a stock_moves row -- so a
// seeded database satisfies the same invariants as one built at the counter
// (npm run check-stock verifies qty == SUM(stock_moves.delta) per item).
//
// `sheet` becomes items.source_sheet, which is what the Summary tab's
// "Against the opening stock" card groups by. The BASELINE table at the top
// of public/app.js is these same items summed per sheet; change one and the
// other must change with it.
//
// Refuses to run against a non-empty items table: re-seeding a live database
// would be a silent way to corrupt it. DESK_ALLOW_RESEED=1 is the deliberate,
// explicit override.
const { db } = require("../src/db");
const { migrate } = require("../src/migrate");
const { createItem } = require("../src/items");
const { setPrice } = require("../src/prices");
const { adjustStock } = require("../src/stock");

// First estimate number. Freely editable from Setup until the first estimate
// is issued, then locked (see POST /api/counters/:name/start).
const ESTIMATE_START = 1001;

const ITEMS = [
  { sheet: "TYRES-ROADLINE", description: "2.75-18 4PR Rib", brand: "Roadline", category: "Tyre", hsn: "4011", unit: "Nos", cost: 1020, sale: 1370, mrp: 1510, qty: 14 },
  { sheet: "TYRES-ROADLINE", description: "3.00-18 6PR Lug", brand: "Roadline", category: "Tyre", hsn: "4011", unit: "Nos", cost: 1480, sale: 1980, mrp: 2190, qty: 9 },
  { sheet: "TYRES-ROADLINE", description: "90/90-17 Tubeless", brand: "Roadline", category: "Tyre", hsn: "4011", unit: "Nos", cost: 1610, sale: 2160, mrp: 2380, qty: 11 },
  { sheet: "TYRES-ROADLINE", description: "100/80-17 Tubeless", brand: "Roadline", category: "Tyre", hsn: "4011", unit: "Nos", cost: 1840, sale: 2470, mrp: 2720, qty: 8 },
  { sheet: "TYRES-ROADLINE", description: "145/80 R12 Radial", brand: "Roadline", category: "Tyre", hsn: "4011", unit: "Nos", cost: 2650, sale: 3550, mrp: 3920, qty: 6 },
  { sheet: "TYRES-DURAGRIP", description: "155/65 R13 Radial", brand: "Duragrip", category: "Tyre", hsn: "4011", unit: "Nos", cost: 3120, sale: 4180, mrp: 4620, qty: 6 },
  { sheet: "TYRES-DURAGRIP", description: "165/80 R14 Radial", brand: "Duragrip", category: "Tyre", hsn: "4011", unit: "Nos", cost: 3780, sale: 5070, mrp: 5590, qty: 5 },
  { sheet: "TYRES-DURAGRIP", description: "185/65 R15 Radial", brand: "Duragrip", category: "Tyre", hsn: "4011", unit: "Nos", cost: 4460, sale: 5980, mrp: 6600, qty: 4 },
  { sheet: "TYRES-DURAGRIP", description: "6.50-16 8PR Lug", brand: "Duragrip", category: "Tyre", hsn: "4011", unit: "Nos", cost: 6150, sale: 8240, mrp: 9100, qty: 3 },
  { sheet: "TYRES-DURAGRIP", description: "7.50-16 16PR Lug", brand: "Duragrip", category: "Tyre", hsn: "4011", unit: "Nos", cost: 9870, sale: 13230, mrp: 14610, qty: 2 },
  { sheet: "TUBES-FLAPS", description: "2.75-18 Butyl Tube", brand: "Flexair", category: "Tube / Flap", hsn: "4013", unit: "Nos", cost: 215, sale: 290, mrp: 320, qty: 30 },
  { sheet: "TUBES-FLAPS", description: "3.00-18 Butyl Tube", brand: "Flexair", category: "Tube / Flap", hsn: "4013", unit: "Nos", cost: 240, sale: 320, mrp: 360, qty: 24 },
  { sheet: "TUBES-FLAPS", description: "145/80 R12 Tube", brand: "Flexair", category: "Tube / Flap", hsn: "4013", unit: "Nos", cost: 330, sale: 440, mrp: 490, qty: 12 },
  { sheet: "TUBES-FLAPS", description: "6.50-16 Tube", brand: "Flexair", category: "Tube / Flap", hsn: "4013", unit: "Nos", cost: 540, sale: 720, mrp: 800, qty: 8 },
  { sheet: "TUBES-FLAPS", description: "7.50-16 Flap", brand: "Flexair", category: "Tube / Flap", hsn: "4012", unit: "Nos", cost: 310, sale: 420, mrp: 460, qty: 10 },
  { sheet: "BATTERIES", description: "9Ah Bike Battery", brand: "Voltara", category: "Battery", hsn: "8507", unit: "Nos", cost: 1150, sale: 1540, mrp: 1700, qty: 6 },
  { sheet: "BATTERIES", description: "35Ah Car Battery", brand: "Voltara", category: "Battery", hsn: "8507", unit: "Nos", cost: 3650, sale: 4890, mrp: 5400, qty: 4 },
  { sheet: "BATTERIES", description: "65Ah Car Battery", brand: "Voltara", category: "Battery", hsn: "8507", unit: "Nos", cost: 5320, sale: 7130, mrp: 7870, qty: 3 },
  { sheet: "BATTERIES", description: "88Ah Truck Battery", brand: "Voltara", category: "Battery", hsn: "8507", unit: "Nos", cost: 7480, sale: 10020, mrp: 11070, qty: 2 },
  { sheet: "OILS-LUBRIX", description: "20W-40 Engine Oil 1 L", brand: "Lubrix", category: "Oil / Lubricant", hsn: "2710", unit: "Nos", cost: 290, sale: 390, mrp: 430, qty: 36 },
  { sheet: "OILS-LUBRIX", description: "20W-50 Engine Oil 1 L", brand: "Lubrix", category: "Oil / Lubricant", hsn: "2710", unit: "Nos", cost: 305, sale: 410, mrp: 450, qty: 30 },
  { sheet: "OILS-LUBRIX", description: "10W-30 Bike Oil 1 L", brand: "Lubrix", category: "Oil / Lubricant", hsn: "2710", unit: "Nos", cost: 335, sale: 450, mrp: 500, qty: 28 },
  { sheet: "OILS-LUBRIX", description: "Gear Oil EP 90 1 L", brand: "Lubrix", category: "Oil / Lubricant", hsn: "2710", unit: "Nos", cost: 260, sale: 350, mrp: 380, qty: 18 },
  { sheet: "OILS-ENGINEX", description: "15W-40 Diesel Oil 5 L", brand: "Enginex", category: "Oil / Lubricant", hsn: "2710", unit: "Nos", cost: 1340, sale: 1800, mrp: 1980, qty: 10 },
  { sheet: "OILS-ENGINEX", description: "5W-30 Car Oil 3.5 L", brand: "Enginex", category: "Oil / Lubricant", hsn: "2710", unit: "Nos", cost: 1680, sale: 2250, mrp: 2490, qty: 8 },
  { sheet: "OILS-ENGINEX", description: "Coolant 1 L", brand: "Enginex", category: "Oil / Lubricant", hsn: "3820", unit: "Nos", cost: 160, sale: 210, mrp: 240, qty: 20 },
  { sheet: "OILS-ENGINEX", description: "Brake Fluid DOT 3 500 ml", brand: "Enginex", category: "Oil / Lubricant", hsn: "3819", unit: "Nos", cost: 150, sale: 200, mrp: 220, qty: 16 },
  { sheet: "OILS-ENGINEX", description: "Multipurpose Grease 500 g", brand: "Enginex", category: "Oil / Lubricant", hsn: "2710", unit: "Nos", cost: 120, sale: 160, mrp: 180, qty: 14 },
  { sheet: "SUNDRIES", description: "Tubeless Valve (pack of 10)", brand: "Other", category: "Other", hsn: "8481", unit: "Nos", cost: 90, sale: 120, mrp: 130, qty: 15 },
  { sheet: "SUNDRIES", description: "Tyre Puncture Kit", brand: "Other", category: "Other", hsn: "4016", unit: "Nos", cost: 140, sale: 190, mrp: 210, qty: 12 }
];

function refuseIfNonEmpty() {
  if (process.env.DESK_ALLOW_RESEED === "1") return;
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM items").get();
  if (n > 0) {
    console.error(`seed: refusing to run -- the items table already holds ${n} row(s). Set DESK_ALLOW_RESEED=1 to override deliberately.`);
    process.exit(1);
  }
}

const seedAll = db.transaction(() => {
  for (const it of ITEMS) {
    const row = createItem({
      description: it.description,
      brand: it.brand,
      category: it.category,
      hsn: it.hsn,
      unit: it.unit,
      gst_rate: 18,
      source_sheet: it.sheet,
    });
    setPrice(row.id, "cost", it.cost, "seed", "synthetic demo seed");
    setPrice(row.id, "sale", it.sale, "seed", "synthetic demo seed");
    setPrice(row.id, "mrp", it.mrp, "seed", "synthetic demo seed");
    adjustStock(row.id, it.qty, "seed", { note: "opening stock (synthetic demo seed)" });
  }
  db.prepare(
    `INSERT INTO counters (name, next_value) VALUES ('EST', ?)
     ON CONFLICT(name) DO UPDATE SET next_value = excluded.next_value`
  ).run(ESTIMATE_START);
});

migrate();
refuseIfNonEmpty();
seedAll();
const totals = db.prepare("SELECT COUNT(*) AS lines, SUM(qty) AS units, SUM(qty * cost) AS cost FROM items").get();
console.log(`seed: ${totals.lines} demo items, ${totals.units} units, landing value ${totals.cost.toFixed(2)}; estimates start at ${ESTIMATE_START}`);
