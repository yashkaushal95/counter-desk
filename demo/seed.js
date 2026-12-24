"use strict";
// Five weeks of made-up trading, ending today. Everything goes through the
// app's own API, on a clock set to each past moment, so bill numbers, stock
// movements, price history and payments are made the way the counter makes
// them, and `npm run check-stock`'s rule holds here too.
// Every shop, person, supplier, item and price is invented.

const SHOP = {
  shop_name: "DEMO AUTO PARTS",
  shop_address: "12 Sample Street, Demo City 000000",
  shop_registered_address: "12 Sample Street, Demo City 000000",
  shop_phone: "000-0000000",
  shop_mobile: "00000-00000",
  shop_email: "shop@example.com",
  shop_gstin: "00-DEMO-GSTIN",
  shop_pan: "DEMO-PAN",
  shop_state: "Demo State",
  bank_name: "Demo Bank",
  bank_branch: "Sample Branch",
  bank_ifsc: "DEMO0000000",
};
const STATE = { party_state: "Demo State", party_state_code: "00", place_of_supply: "Demo State" };
const FIRMS = [
  { party_name: "Demo Transport Co.", party_address: "Plot 12, Transport Nagar, Demo City", party_gstin: "00-DEMO-BUYER-1", ...STATE },
  { party_name: "Sample Travels", party_address: "4 Example Road, Demo City", party_gstin: "00-DEMO-BUYER-2", ...STATE },
  { party_name: "Example Agro Services", party_address: "Test Village, Demo District", party_gstin: "00-DEMO-BUYER-3", ...STATE },
];
const WALK_INS = ["", "", "", "Walk-in customer", "Sample Garage", "Test Motors", "Example Cycle Works"];

const RealDate = Date;
const DAY = 864e5;

// Runs fn with the page's clock standing at `ms`.
function at(ms, fn) {
  const before = globalThis.Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) { args.length ? super(...args) : super(ms); }
    static now() { return ms; }
  };
  try {
    return fn();
  } finally {
    globalThis.Date = before;
  }
}

function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = function seed(app) {
  const call = (method, url, body) => {
    let out;
    app.handle({ method, url, body }, (r) => (out = r));
    const json = out && JSON.parse(out.body);
    if (!out || out.status >= 400) throw new Error(`demo data: ${method} ${url}: ${json ? json.error : "no answer"}`);
    return json;
  };
  const rnd = random(20261224);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const now = RealDate.now();
  const time = (daysAgo, hour, minute = 0) => {
    const d = new RealDate(now - daysAgo * DAY);
    return new RealDate(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute).getTime();
  };
  const items = () => call("GET", "/api/items").items;
  const find = (text) => items().find((i) => `${i.brand} ${i.description}`.includes(text));
  const line = (item, qty) => ({ item_id: item.id, qty, rate: item.sale });

  at(time(36, 9), () => {
    call("PUT", "/api/settings", SHOP);
    require("../scripts/seed.js"); // the repository's own made-up stock
  });

  const unpaid = [];
  let lastEstimate;
  const bill = (daysAgo, hour, taxed) => at(time(daysAgo, hour, Math.floor(rnd() * 60)), () => {
    const stock = items().filter((i) => i.qty > 2);
    const cheap = stock.filter((i) => i.sale < 1000);
    const lines = [line(pick(rnd() < (taxed ? 0.9 : 0.35) ? stock : cheap), 1 + (taxed && rnd() < 0.5 ? 1 : 0))];
    for (let n = rnd() < 0.55 ? 1 : 0; n > 0; n--) {
      const item = pick(cheap.filter((i) => i.id !== lines[0].item_id));
      lines.push(line(item, item.sale < 500 ? 1 + Math.floor(rnd() * 2) : 1));
    }
    const total = lines.reduce((sum, l) => sum + l.qty * l.rate, 0);
    const discount = rnd() < 0.3 ? (total > 2000 ? { discount_type: "amount", discount_value: 100 } : { discount_type: "pct", discount_value: 5 }) : {};
    const half = Math.floor(total / 200) * 100;
    const r = rnd();
    let payments = [{ mode: taxed ? "bank" : "cash" }];
    if (r < 0.4) payments = [{ mode: "upi" }];
    else if (r < 0.5 && half) payments = [{ mode: "cash", amount: half }, { mode: "upi", amount: 100 }];
    else if (r > (taxed ? 0.7 : 0.94)) payments = taxed && r > 0.85 && half ? [{ mode: "bank", amount: half }] : [];
    const who = taxed ? pick(FIRMS) : { party_name: pick(WALK_INS) };
    const { document } = call("POST", "/api/documents", { kind: taxed ? "TAX" : "EST", ...who, ...discount, lines, payments });
    if (!payments.length) unpaid.push(document.id);
    if (!taxed) lastEstimate = document.id;
  });

  // What else happened, by trading days before today, at five in the evening.
  const events = {
    18: () => {
      // A supplier's invoice comes in: stock up, landing prices recorded.
      const rows = [["20W-40", 24, 296], ["15W-40", 6, 1375], ["185/65 R15 Radial", 4, 4540], ["35Ah", 2, 3700]].map(([text, qty, rate]) => {
        const i = find(text);
        return { item_id: i.id, description: i.description, qty, rate };
      });
      call("POST", "/api/purchases/import", { vendor: "Sample Wholesale Traders", invoice_number: "SWT/118", rows });
      call("POST", "/api/owed", { who: "Sample Wholesale Traders", amount: 41000, note: "Invoice SWT/118" });
    },
    10: () => call("POST", "/api/items/bulk-price-revision", {
      item_ids: items().filter((i) => i.brand === "Lubrix").map((i) => i.id),
      mode: "percent", value: 4, revised_handling: "relative", reason: "New Lubrix price list",
    }),
    7: () => {
      call("POST", "/api/owed/1/payments", { mode: "bank", amount: 20000 });
      call("POST", "/api/owed", { who: "Example Battery House", amount: 7400, note: "Two batteries on credit" });
      if (unpaid[0]) call("POST", `/api/documents/${unpaid[0]}/payments`, { mode: "upi", amount: 100, note: "Part of the old balance" });
    },
    4: () => {
      call("POST", `/api/items/${find("Coolant").id}/stock`, { delta: -1, kind: "correction", note: "Shelf count: one fewer than the app" });
      call("POST", `/api/items/${find("3.00-18 Butyl").id}/stock`, { delta: -1, kind: "damage", note: "Punctured in storage" });
    },
    2: () => {
      call("POST", "/api/documents", { kind: "PROFORMA", ...FIRMS[1], lines: [line(find("65Ah"), 1)], payments: [] });
      call("POST", `/api/documents/${lastEstimate}/cancel`);
    },
  };

  const days = [];
  for (let day = 35; day >= 1; day--) if (new RealDate(time(day, 12)).getDay() !== 0) days.push(day); // shut on Sundays
  days.forEach((day, i) => {
    bill(day, 11, i % 5 === 2);
    if (rnd() < 0.7) bill(day, 13, false);
    if (rnd() < 0.4) bill(day, 15, false);
    const event = events[days.length - i];
    if (event) at(time(day, 17), event);
  });
  // This morning, if there has been a morning yet.
  const hour = new RealDate(now).getHours();
  if (hour >= 10) bill(0, 9, false);
  if (hour >= 11) bill(0, 10, true);
};
