"use strict";
/* Ported from the original single-file prototype (not published). The storage layer is replaced —
   everything now goes through the REST API — but the reused, tested pieces
   (item picker search, bill totals/printing via src/lib/shared.js, CSV
   import mapping) keep their original shape. See the project notes (Phase 2)
   for the field-name renames (cat->category, rate->sale, gst->gst_rate,
   since->purchase_year, desc->description) needed to match the DB schema. */

const { inr, words, parseCSV, toCSV, sniffCat, dmy, todayISO, isDueDate, kindLabel, num: n, hsnError, paymentSummary } = window.DeskLib;
// emailOutcomeNote() lives in src/lib/dayCloseUI.js, used by this file's
// "Finish for the day" button (14 Aug 2026) — see that file's own comment.
// Falls back to a no-op if dayCloseUI.js failed to load, so the rest of this
// page still renders and works instead of dying at this top-level throw.
const { emailOutcomeNote } = window.DeskDayClose || { emailOutcomeNote: () => "" };

const CATS = ["Tyre", "Tube / Flap", "Battery", "Oil / Lubricant", "Other"];
const CATCLASS = { "Tyre": "tyre", "Tube / Flap": "tube", "Battery": "batt", "Oil / Lubricant": "oil", "Other": "other" };
const SEED_BRANDS = ["Roadline", "Duragrip", "Flexair", "Voltara", "Lubrix", "Enginex", "Other"];

// Opening stock per source_sheet, for the Summary tab's "Against the opening
// stock" card. In this public copy it is the made-up demo stock from
// scripts/seed.js, summed per sheet; the two must change together.
const BASELINE = [
  { sheet: "TYRES-ROADLINE", g: "Roadline tyres", units: 48, cost: 75930 },
  { sheet: "TYRES-DURAGRIP", g: "Duragrip tyres", units: 20, cost: 93650 },
  { sheet: "TUBES-FLAPS", g: "Tubes and flaps", units: 84, cost: 23590 },
  { sheet: "BATTERIES", g: "Batteries", units: 15, cost: 52420 },
  { sheet: "OILS-LUBRIX", g: "Lubrix oils", units: 112, cost: 33650 },
  { sheet: "OILS-ENGINEX", g: "Enginex oils", units: 68, cost: 34120 },
  { sheet: "SUNDRIES", g: "Sundries", units: 27, cost: 3030 }
];

let ITEMS = [];
let SETTINGS = {};
let COUNTERS = [];
let PRINTERS = [];
let OPS = { backup: {}, email: {}, weeklyExport: {} };
let draft = null;
let lastSaved = null;
let offerSel = new Set();
let stockSel = new Set();
let imp = null,
  pickIdx = -1,
  pickList = [];
let adjItemId = null;
let lastBillsList = [];
let billPaymentChoice = null; // null | "cash" | "upi" | "mixed" | "other" | "notpaid" — the payment tap (build plan section 11, "mixed" added Phase 4)
let billPaymentAttention = false; // true only right after Save was blocked for no payment decision — cleared the instant one is made (15 Aug 2026 payment-decision gate)
let payDocId = null;
let OUTSTANDING = [];
let outSort = { field: "balance", dir: "desc" };
let OWED = []; // "Money we owe" entries (Phase 7b); each already carries its own paid and balance
let OWED_TOTALS = { entries: 0, settled: 0, amount: 0, paid: 0, balance: 0, pct: null };
let owedShowArchived = false;
let owedLoadFailed = false;
let owedOpenId = null; // which entry the modal is showing; null when it is closed

/* ============================ helpers ============================ */
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function fetchJSON(url, opts) {
  opts = opts || {};
  const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
  const res = await fetch(url, Object.assign({}, opts, { headers }));
  let body = null;
  try {
    body = await res.json();
  } catch (e) {
    /* no body */
  }
  if (!res.ok) throw new Error((body && body.error) || `request failed (${res.status})`);
  return body || {};
}

function download(name, text, type) {
  const b = new Blob([text], { type: type || "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(b);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

// Binary sibling of download() above, added Phase 10 for the accountant
// workbook. It is a separate function rather than a change to download()
// because download() has five existing callers, all handing it CSV text, and
// a Blob built from a string is not the same object as a Blob handed back by
// fetch — widening the old one would have put every existing export at risk to
// save four lines.
function downloadBlob(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

function toast(msg, isError) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("err", !!isError);
  t.classList.add("on");
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove("on"), isError ? 3600 : 2100);
}
function setPage(rule) {
  const el = document.getElementById("pageRule");
  if (el) el.textContent = "@page{" + rule + "}";
}

/* ============================ data loading ============================ */
async function loadItems() {
  const { items } = await fetchJSON("/api/items");
  ITEMS = items;
}
async function loadSettings() {
  const { settings } = await fetchJSON("/api/settings");
  SETTINGS = settings;
}
async function loadCounters() {
  const { counters } = await fetchJSON("/api/counters");
  COUNTERS = counters;
}
async function loadPrinters() {
  const { printers } = await fetchJSON("/api/printers");
  PRINTERS = printers;
}
async function loadOpsStatus() {
  OPS = await fetchJSON("/api/ops/status");
}

/* ============================ draft bill ============================ */
// TAX and PROFORMA share the same invoice template and GST breakup —
// "identical to tax invoice with the heading swapped" (build plan section 5)
// — so every place that used to check draft.type === "TAX" now checks isTaxed().
function isTaxed(type) {
  return type === "TAX" || type === "PROFORMA";
}
// kindLabel() moved to src/lib/shared.js in Phase 10 and is destructured at
// the top of this file. The accountant workbook is written on the server and
// prints the same three words, so the rule has one owner rather than two that
// could drift — and the three files reachable from the Saved Bills filter bar
// cannot disagree about what a tax invoice is called. Behaviour, including the
// "Estimate" fallback for anything unrecognised, is unchanged.
function newDraft() {
  draft = {
    type: "EST",
    no: null,
    date: todayISO(),
    // FIX 2 (Aug 2026): one key per fresh draft, sent with every save
    // attempt for it. A failed/timed-out save re-enables the button but
    // does NOT call newDraft(), so a manual retry reuses this same key and
    // the server recognizes it as the same bill (see billing.js's
    // saveDocument()) — only a successful save or an explicit new draft
    // rotates it.
    saveKey: crypto.randomUUID(),
    igst: false,
    incl: true,
    party: { name: "", addr: "", gstin: "", phone: "", state: "", state_code: "" },
    consignee: { same: true, name: "", addr: "", gstin: "", state: "", state_code: "" },
    transport_mode: "",
    payment_mode: "",
    place_of_supply: "",
    lines: [],
    disc: 0,
    disc_type: "pct",
    round: 1,
    note: "",
  };
}
function totals(d) {
  return window.DeskLib.totals({
    lines: d.lines.map((l) => ({ qty: l.qty, rate: l.rate, gst_rate: l.gst_rate })),
    discount_type: d.disc_type === "amount" ? "amount" : "pct",
    discount_value: d.disc,
    round: Number(d.round) === 1,
    taxed: isTaxed(d.type),
    rate_inclusive: d.incl,
  });
}

/* ============================ payment block (build plan section 11 / Phase 3b) ============================ */
// Printed only when a payment has actually been recorded — shared.paymentSummary()
// returns null for a document with none, and both callers skip the block
// entirely in that case, so an ordinary unpaid quotation is unaffected. A
// balance still due gets its own bold row; paid-in-full collapses to one
// line since there's nothing left to chase.
function estPaymentBlockHTML(summary) {
  if (!summary) return "";
  if (summary.balance <= 0.004) {
    return `<div class="s-payment s-payment-paid">Paid in full — ${esc(summary.modes)}</div>`;
  }
  return `<div class="s-payment">
    <div class="s-payment-row"><span>Paid — ${esc(summary.modes)}</span><span>₹${inr(summary.received, true)}</span></div>
    <div class="s-payment-row s-payment-due"><span>Balance due</span><span>₹${inr(summary.balance, true)}</span></div>
  </div>`;
}
function invPaymentBlockHTML(summary) {
  if (!summary) return `<div class="inv-payment-slot" data-phase="3b"></div>`;
  if (summary.balance <= 0.004) {
    return `<div class="inv-payment inv-payment-paid">Paid in full — ${esc(summary.modes)}</div>`;
  }
  return `<div class="inv-payment">
    <div class="inv-row"><span class="inv-label">Paid by</span><span class="inv-val">${esc(summary.modes)}</span></div>
    <div class="inv-row"><span class="inv-label">Amount paid</span><span class="inv-val">₹${inr(summary.received, true)}</span></div>
    <div class="inv-row inv-payment-due"><span class="inv-label">Balance due</span><span class="inv-val">₹${inr(summary.balance, true)}</span></div>
  </div>`;
}

/* ============================ estimate sheet render (A5, bill-book look) ============================ */
// EST only, from Phase 4 — TAX and PROFORMA moved to invoiceHTML() below,
// the template matching "Proforma Invoice - layout reference.xlsx" (A4 in
// that reference; A5 in this app since 11 Aug 2026, see invoiceHTML()).
function sheetHTML(d, forPrint) {
  const c = SETTINGS,
    t = totals(d);
  const minRows = forPrint ? 12 : 10;
  let rows = "";
  d.lines.forEach((l) => {
    const amt = n(l.qty) * n(l.rate);
    rows += `<tr>
      <td class="d">${esc(l.desc)}</td>
      <td class="d c">${l.qty === "" || l.qty == null ? "" : esc(l.qty)}</td>
      <td class="d r">${l.rate === "" || l.rate == null ? "" : inr(l.rate, true)}</td>
      <td class="d r">${inr(amt, true)}</td></tr>`;
  });
  for (let i = d.lines.length; i < minRows; i++) {
    rows += `<tr><td class="d">&nbsp;</td><td class="d"></td><td class="d"></td><td class="d"></td></tr>`;
  }
  let subs = "";
  if (n(d.disc) > 0) {
    const isAmt = d.disc_type === "amount";
    subs += `<tr class="s-sub"><td colspan="2"></td><td class="r">Less discount${isAmt ? "" : " " + n(d.disc) + "%"}</td><td class="r">${isAmt ? "Rs " : ""}${inr(t.disc, true)}</td></tr>`;
  }
  if (Math.abs(t.round_off) > 0.004)
    subs += `<tr class="s-sub"><td colspan="2"></td><td class="r">Round off</td><td class="r">${t.round_off < 0 ? "-" : ""}${inr(Math.abs(t.round_off), true)}</td></tr>`;

  const showMantra = c.show_mantra === "1" || c.show_mantra === true;

  return `<div class="sheet">
    ${showMantra && c.mantra ? `<div class="s-mantra">${esc(c.mantra)}</div>` : ""}
    <div class="s-kind"><span>Estimate / Quotation</span></div>
    <div class="s-name">${esc(c.shop_name || "")}</div>
    <div class="s-tag">${esc(c.shop_tag || "")}</div>
    <div class="s-rule"></div>
    <div class="s-addr">${esc(c.shop_address || "")}<br>Phone : ${esc(c.shop_phone || "")}, Mobile : ${esc(c.shop_mobile || "")}<br>Email : ${esc(c.shop_email || "")}</div>
    <div class="s-meta">
      <div class="s-no">No. <b>${d.no ? esc(d.no) : "(assigned on save)"}</b></div>
      <div class="s-date">Date ……… ${esc(dmy(d.date))} ………</div>
    </div>
    <div class="s-ms">M/s. <span class="s-line">${esc(d.party.name) || "&nbsp;"}</span></div>
    <div class="s-ms" style="margin-top:4px"><span class="s-line">${esc([d.party.addr, d.party.phone].filter(Boolean).join(" · ")) || "&nbsp;"}</span></div>
    <table class="s-tbl">
      <colgroup><col><col style="width:11%"><col style="width:17%"><col style="width:20%"></colgroup>
      <thead><tr><th>Particulars</th><th>Qty.</th><th>Rate</th><th>Amount</th></tr></thead>
      <tbody>${rows}${subs}
        <tr class="s-tot"><td colspan="2"></td><td class="r">TOTAL</td><td class="r">${inr(t.total, true)}</td></tr>
      </tbody>
    </table>
    <div class="s-words">Rs. ${esc(words(t.total))}</div>
    ${estPaymentBlockHTML(paymentSummary(d.payments, t.total))}
    ${d.note ? `<div class="s-note">Note : ${esc(d.note)}</div>` : ""}
    <div class="s-foot"><div>Customer's Signature</div><div>Signature</div></div>
  </div>`;
}

/* ============================ tax / proforma invoice render (A5) ============================ */
// Matches "Proforma Invoice - layout reference.xlsx" block-for-block (build
// plan section 5). TAX and PROFORMA share this template — "identical to tax
// invoice with the heading swapped" — so `kind` only changes the title text
// and the invoice-number label.
//
// The Excel's own six typos are fixed here at the source (prescribted->
// prescribed, damand->demand, jurisdication->jurisdiction, "loss or
// damaged"->"loss or damage", Receipient->Recipient) and nowhere else —
// every other word of the certification clause and terms of sale is
// verbatim. Excel's own mid-sentence line breaks (a column-width artifact,
// e.g. "...directly" / "or indirectly...") are not reproduced; CSS reflows
// the same, unedited sentence naturally instead.
//
// GST math: CGST/SGST/IGST come from shared totals()'s t.gmap, which is
// mode-safe already (see src/lib/shared.js) — one pair of rows per distinct
// gst_rate present on the bill, IGST alone when d.igst, never both. The
// "Total Taxable Value" row is t.taxable (correctly derived by totals()
// whether the operator's rate was GST-inclusive or exclusive) so that row
// plus the tax rows always reconciles to Grand Total (t.total) exactly,
// under either mode. Relabelled from bare "Total" (Aug 2026 feedback pass,
// FIX 3) — it sat directly above "Grand Total" and read as if it were the
// bill's total, not the pre-tax figure it actually is.
function effectiveHsn(l) {
  if (l.hsn) return l.hsn;
  const item = l.item_id ? ITEMS.find((x) => x.id === l.item_id) : null;
  if (!item) return "";
  return item.hsn || SETTINGS["hsn_default:" + item.category] || "";
}
function invoiceHTML(d, forPrint) {
  const c = SETTINGS,
    t = totals(d),
    isProforma = d.type === "PROFORMA",
    title = isProforma ? "PROFORMA INVOICE" : "TAX INVOICE",
    noLabel = isProforma ? "Proforma Invoice No." : "Invoice No.";
  // No blank filler rows here — that's a bill-book convention (paper to write
  // on by hand) that a generated document has no use for. The A5 estimate
  // keeps its filler rows (sheetHTML(), unchanged); this one renders exactly
  // as many rows as there are lines.
  const minRows = 0;

  const missing = d.lines.filter((l) => l.desc && !effectiveHsn(l));

  let rows = "";
  let totalQty = 0;
  d.lines.forEach((l, i) => {
    const amt = n(l.qty) * n(l.rate);
    totalQty += n(l.qty);
    rows += `<tr>
      <td class="c">${i + 1}</td>
      <td>${esc(l.desc)}</td>
      <td class="c">${esc(effectiveHsn(l))}</td>
      <td class="c">${l.qty === "" || l.qty == null ? "" : esc(l.qty)} ${esc(l.unit || "")}</td>
      <td class="r">${l.rate === "" || l.rate == null ? "" : inr(l.rate, true)}</td>
      <td class="r">${inr(amt, true)}</td></tr>`;
  });
  for (let i = d.lines.length; i < minRows; i++) {
    rows += `<tr><td>&nbsp;</td><td></td><td></td><td></td><td></td><td></td></tr>`;
  }

  let taxRows = "";
  if (n(d.disc) > 0) {
    const isAmt = d.disc_type === "amount";
    taxRows += `<tr class="inv-subrow"><td colspan="5" class="r">Less discount${isAmt ? "" : " " + n(d.disc) + "%"}</td><td class="r">-${isAmt ? "Rs " : ""}${inr(t.disc, true)}</td></tr>`;
  }
  const rates = Object.keys(t.gmap).sort((a, b) => a - b);
  rates.forEach((r) => {
    const g = t.gmap[r];
    if (g.tax <= 0 && n(r) === 0) return;
    if (d.igst) {
      taxRows += `<tr class="inv-subrow"><td colspan="5" class="r">IGST ${r}%</td><td class="r">${inr(g.tax, true)}</td></tr>`;
    } else {
      taxRows += `<tr class="inv-subrow"><td colspan="5" class="r">CGST ${n(r) / 2}%</td><td class="r">${inr(g.tax / 2, true)}</td></tr>`;
      taxRows += `<tr class="inv-subrow"><td colspan="5" class="r">SGST ${n(r) / 2}%</td><td class="r">${inr(g.tax / 2, true)}</td></tr>`;
    }
  });
  if (Math.abs(t.round_off) > 0.004)
    taxRows += `<tr class="inv-subrow"><td colspan="5" class="r">Round off</td><td class="r">${t.round_off < 0 ? "-" : ""}${inr(Math.abs(t.round_off), true)}</td></tr>`;

  const cn = d.consignee && !d.consignee.same
    ? d.consignee
    : { name: d.party.name, addr: d.party.addr, gstin: d.party.gstin, state: d.party.state, state_code: d.party.state_code };

  const row = (label, val, bold) => `<div class="inv-row"><span class="inv-label">${label}</span><span class="inv-val${bold ? " inv-bold" : ""}">${val || ""}</span></div>`;
  // If a comma-joined line still wraps at the column width, it should wrap
  // after a comma, not mid-phrase (never between two words of a branch name) — replace
  // spaces within each comma segment with a non-breaking space so the browser
  // can only break where a comma already reads naturally.
  const commaWrap = (s) => esc(s).split(", ").map((seg) => seg.replace(/ /g, " ")).join(", ");

  return `<div class="inv">
    ${!forPrint && missing.length ? `<div class="note" style="margin-bottom:10px;border-color:#eec9c9;background:#fdf0f0;color:#6b0f12"><b>Missing HSN.</b> ${missing.length} line${missing.length === 1 ? " has" : "s have"} no HSN, even after the category default in Setup: ${esc(missing.map((l) => l.desc).join(", "))}. GSTR-1 needs an HSN-wise summary — fill these in before issuing.</div>` : ""}
    <div class="inv-box inv-title">${title}</div>
    <div class="inv-box inv-mast">
      <div class="inv-shopname">${esc(c.shop_name || "")}</div>
      <div class="inv-addr">${esc(c.shop_registered_address || "")}</div>
      <div class="inv-addr">Phone : ${esc(c.shop_phone || "")}${c.shop_mobile ? " , Mobile : " + esc(c.shop_mobile) : ""} , E-mail : ${esc(c.shop_email || "")}</div>
    </div>
    <div class="inv-box inv-2col">
      <div class="inv-col">
        ${row("GSTIN No. :", esc(c.shop_gstin || ""))}
        ${row("Pan No. :", esc(c.shop_pan || ""))}
        ${row("State :", esc(c.shop_state || ""))}
        ${row("State Code :", esc(c.shop_state_code || ""))}
        ${row("Bank :", commaWrap([c.bank_name, c.bank_branch || ""].filter(Boolean).join(", ")))}
        <div class="inv-row"><span class="inv-label">A/c No. :</span><span class="inv-val inv-half">${esc(c.bank_account_no || "")}</span><span class="inv-label">IFSC :</span><span class="inv-val">${esc(c.bank_ifsc || "")}</span></div>
      </div>
      <div class="inv-col">
        ${row(noLabel, `<b>${esc(d.no || "(assigned on save)")}</b>`)}
        ${row("Date", esc(dmy(d.date)))}
        ${row("Mode of Transport", esc(d.transport_mode || ""))}
        ${row("Mode of Payment", esc(d.payment_mode || ""))}
        ${row("Place of Supply", esc(d.place_of_supply || ""))}
      </div>
    </div>
    <div class="inv-box inv-2col">
      <div class="inv-col">
        <div class="inv-blocktitle">Details of Recipient (Billed to) :</div>
        ${row("M/s", esc(d.party.name || ""), true)}
        ${row("", esc(d.party.addr || ""), true)}
        ${row("GSTIN No.:", esc(d.party.gstin || ""), true)}
        ${row("State:", esc(d.party.state || ""), true)}
        ${row("State Code:", esc(d.party.state_code || ""), true)}
      </div>
      <div class="inv-col">
        <div class="inv-blocktitle">Details of Consignee (Shipped to) :</div>
        ${row("M/s", esc(cn.name || ""), true)}
        ${row("", esc(cn.addr || ""), true)}
        ${row("GSTIN No.:", esc(cn.gstin || ""), true)}
        ${row("State:", esc(cn.state || ""), true)}
        ${row("State Code:", esc(cn.state_code || ""), true)}
      </div>
    </div>
    <table class="inv-tbl">
      <colgroup><col style="width:6%"><col><col style="width:11%"><col style="width:13%"><col style="width:14%"><col style="width:16%"></colgroup>
      <thead><tr><th>S. No.</th><th>Description of Goods</th><th>HSN Code</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead>
      <tbody>
        ${rows}
        <tr class="inv-tot inv-subrow"><td colspan="3">Total Taxable Value</td><td class="c">${inr(totalQty)}</td><td></td><td class="r">${inr(t.taxable, true)}</td></tr>
        ${taxRows}
        <tr class="inv-grand"><td colspan="5" class="r">Grand Total</td><td class="r">${inr(t.total, true)}</td></tr>
      </tbody>
    </table>
    <div class="inv-box inv-words"><b>Rs. In word: </b>${esc(words(t.total))}</div>
    ${invPaymentBlockHTML(paymentSummary(d.payments, t.total))}
    ${d.note ? `<div class="inv-box inv-note"><b>Note: </b>${esc(d.note)}</div>` : ""}
    <div class="inv-box inv-cert">
      <b>Certified that the Particulars given above are true and correct and the amount indicated :</b>
      <div>a)&nbsp; represent the price actually charged and that there is no flow additional consideration directly or indirectly from the buyer or</div>
      <div>b)&nbsp; is provisional as additional consideration will be received from the buyer on account of</div>
    </div>
    <div class="inv-box inv-terms">
      <b>Terms of Sale :</b>
      <div>1) Goods once sold will not be taken back or exchanged.</div>
      <div>2) Seller is not responsible for any loss or damage of goods in transit</div>
      <div>3) Buyer undertakes to submit prescribed ST declaration to sender on demand.<br>Dispute if any will be subject to seller court jurisdiction</div>
    </div>
    <div class="inv-sign">
      <div>For, ${esc(c.shop_name || "")}</div>
      <div class="inv-sign-line">(Signature)</div>
    </div>
  </div>`;
}

// Dispatcher — EST keeps the A5 bill-book look, TAX/PROFORMA use the A5
// invoice template (A4 removed 11 Aug 2026 — the shop printer stays loaded
// with A5 only, confirmed with the owner; see the project notes). Used everywhere a
// document gets turned into HTML: the live preview pane, the print surface,
// and reprinting a saved bill.
function documentHTML(d, forPrint) {
  return isTaxed(d.type) ? invoiceHTML(d, forPrint) : sheetHTML(d, forPrint);
}
// True, unscaled page-content width — the SAME number doPrintBill()'s
// shrinkToFit() call below uses, so the live preview and the print output
// can never drift apart (11 Aug 2026 layout pass: the preview used to
// render at whatever width its grid column happened to be, reflowing text
// at a narrower measure than would ever actually print — e.g. the tax
// invoice's bank block wrapping to 3 lines on screen but 2 on paper). One
// constant for both templates now that TAX/PROFORMA share the estimate's A5
// page geometry — 148mm A5 width minus 8mm margin on each side.
const A5_TRUE_WIDTH_MM = 132;
const MM_TO_PX = 96 / 25.4;

// Renders #billPreview's document at its true, unscaled page width (and,
// for the estimate, its true print padding — lighter than the on-screen
// decorative padding) and then scales the whole thing down with CSS `zoom`
// to fit the visible panel. zoom, not transform: the element still lays
// out (and wraps text) at the true width first; zoom only changes how big
// that already-decided layout renders, so every line break stays identical
// to what shrinkToFit() below measures for print. Never scales up past 1 —
// a panel wider than the true page just shows it at full size, unscaled.
function fitPreview() {
  const wrap = $("#billPreview");
  const inv = wrap.querySelector(".inv");
  const sheet = wrap.querySelector(".sheet");
  const el = inv || sheet;
  if (!el) return;
  el.style.zoom = "";
  if (!inv) {
    el.style.padding = "6mm 5mm"; // matches @media print's .sheet padding, not the on-screen decorative padding
  }
  el.style.width = A5_TRUE_WIDTH_MM + "mm";
  el.style.maxWidth = "none";
  const trueWidthPx = A5_TRUE_WIDTH_MM * MM_TO_PX;
  const panelWidthPx = wrap.clientWidth;
  const scale = panelWidthPx > 0 ? Math.min(1, (panelWidthPx / trueWidthPx) * 0.995) : 1;
  el.style.zoom = scale;
}
function renderPreview() {
  $("#billPreview").innerHTML = documentHTML(draft, false);
  fitPreview();
  renderBillPayment();
}

/* ============================ payment tap (build plan section 11 / Phase 4) ============================ */
// Cash/UPI assume the full current total — the button label shows it so the
// tap is a confirmation, not a guess. "Cash + UPI" and "Other / part payment"
// each open their own fields and take over from the Cash/UPI selection. Only
// one of the two can be open at a time: renderBillPayment() drives both display
// toggles from billPaymentChoice on every render, so they are mutually
// exclusive by construction rather than by a handler remembering to close the
// other one.
//
// Phase 4 (Aug 2026): "Cash + UPI" is the mixed case, stored as TWO payment
// rows, one per mode, so payments.mode stays meaningful for the daily summary's
// per-mode split. Its two amounts are deliberately NOT forced to sum to the
// bill total — a part payment split across two modes is a real case, and the
// running balance is shown live instead. They may not EXCEED the total: see
// paymentOverTotal() below, and recordPayment()'s server-side guard which is
// the backstop for the same rule.
function renderBillPayment() {
  const total = totals(draft).total;
  $("#bPayCash").textContent = `Cash · ₹${inr(total, true)}`;
  $("#bPayUpi").textContent = `UPI · ₹${inr(total, true)}`;
  $("#bPayCash").classList.toggle("sel", billPaymentChoice === "cash");
  $("#bPayUpi").classList.toggle("sel", billPaymentChoice === "upi");
  $("#bPayNotPaid").classList.toggle("sel", billPaymentChoice === "notpaid");
  $("#bPayMixedFields").style.display = billPaymentChoice === "mixed" ? "block" : "none";
  $("#bPayOtherFields").style.display = billPaymentChoice === "other" ? "block" : "none";
  const status = $("#bPayStatus");
  if (billPaymentChoice === "cash" || billPaymentChoice === "upi") {
    status.textContent = `Recording ${billPaymentChoice === "cash" ? "Cash" : "UPI"} · ₹${inr(total, true)} in full.`;
  } else if (billPaymentChoice === "notpaid") {
    status.textContent = `Recording as not paid — the full ₹${inr(total, true)} will show as money owed by this customer.`;
  } else if (billPaymentChoice === "mixed") {
    const cash = n($("#bPayMixedCash").value);
    const upi = n($("#bPayMixedUpi").value);
    const got = cash + upi;
    if (got <= 0) {
      status.textContent = "Enter how much came in as cash and how much by UPI — one of the two is enough.";
    } else if (got - total > 0.004) {
      status.textContent = `Cash ₹${inr(cash, true)} + UPI ₹${inr(upi, true)} = ₹${inr(got, true)}, but the bill is ₹${inr(total, true)}. That is ₹${inr(got - total, true)} too much — this will not save until you correct it.`;
    } else if (total - got > 0.004) {
      status.textContent = `Recording Cash ₹${inr(cash, true)} + UPI ₹${inr(upi, true)} = ₹${inr(got, true)} — balance ₹${inr(total - got, true)} stays outstanding.`;
    } else {
      status.textContent = `Recording Cash ₹${inr(cash, true)} + UPI ₹${inr(upi, true)} = ₹${inr(got, true)} in full.`;
    }
  } else if (billPaymentChoice === "other") {
    const amount = n($("#bPayAmount").value);
    if (amount <= 0) {
      status.textContent = "Fill in the amount actually received — leave blank and this bill stays fully outstanding.";
    } else if (amount - total > 0.004) {
      status.textContent = `₹${inr(amount, true)} is more than the bill's ₹${inr(total, true)} — ₹${inr(amount - total, true)} too much. This will not save until you correct it.`;
    } else {
      status.textContent = `Recording ${$("#bPayModeSel").value} · ₹${inr(amount, true)}${total - amount > 0.004 ? ` — balance ₹${inr(total - amount, true)} stays outstanding` : ""}.`;
    }
  } else {
    status.textContent = "No payment recorded — bill will be fully outstanding.";
  }
  const reason = paymentBlockReason();
  // An over-payment is not "incomplete", it is wrong — so it raises the
  // attention outline the moment the number is typed, without waiting for a
  // blocked save. Nothing-chosen-yet still waits for the save attempt, because
  // a blank payment block is the normal starting state of every bill and
  // outlining it in red on sight would make the warning mean nothing.
  if (paymentOverTotal()) billPaymentAttention = true;
  // Clears itself the instant the block is savable — never needs a timer.
  if (billPaymentAttention && !reason) billPaymentAttention = false;
  $("#bPayCard").classList.toggle("attn", billPaymentAttention);
  $("#bPayNeedChoice").style.display = billPaymentAttention ? "block" : "none";
  if (billPaymentAttention) $("#bPayNeedChoice").textContent = reason || "";
}
// True when MORE money has been entered than the bill is for. Only the two
// typed-amount paths can reach it — Cash, UPI and Not paid are exact by
// construction. 0.004 is deliberately the same epsilon shared.js's
// paymentSummary() uses for "Paid in full" and the same one recordPayment()
// guards with, so the screen, the server and the printed bill can never
// disagree about a bill.
function paymentOverTotal() {
  const total = totals(draft).total;
  if (billPaymentChoice === "mixed") return n($("#bPayMixedCash").value) + n($("#bPayMixedUpi").value) - total > 0.004;
  if (billPaymentChoice === "other") return n($("#bPayAmount").value) - total > 0.004;
  return false;
}
// Null when the payment block may be saved, otherwise the exact sentence to put
// in front of the operator. Three distinct reasons, and they must not say the
// same thing: nothing chosen at all (the 15 Aug 2026 gate), a chosen path with
// no amount typed, and more money than the bill (Phase 4). recordPayment()
// blocks the last one server-side as well — this is the copy that stops him
// ever reaching it.
function paymentBlockReason() {
  const total = totals(draft).total;
  if (billPaymentChoice === "cash" || billPaymentChoice === "upi" || billPaymentChoice === "notpaid") return null;
  if (billPaymentChoice === "mixed") {
    const cash = n($("#bPayMixedCash").value);
    const upi = n($("#bPayMixedUpi").value);
    if (cash + upi <= 0) return "Enter how much came in as cash and how much by UPI before saving — one of the two is enough.";
    if (cash + upi - total > 0.004)
      return `That is more money than the bill. Cash ₹${inr(cash, true)} + UPI ₹${inr(upi, true)} comes to ₹${inr(cash + upi, true)}, and the bill is ₹${inr(total, true)}. Correct the amounts before saving.`;
    return null;
  }
  if (billPaymentChoice === "other") {
    const amount = n($("#bPayAmount").value);
    if (amount <= 0) return "Fill in the amount actually received before saving.";
    if (amount - total > 0.004)
      return `That is more money than the bill. You have entered ₹${inr(amount, true)} and the bill is ₹${inr(total, true)}. Correct the amount before saving.`;
    return null;
  }
  return "Choose how this bill was paid before saving: Cash, UPI, Cash + UPI, part payment, or Not paid yet.";
}
// Nothing-chosen (null) is the one state that must NOT save silently — that was
// the 15 Aug 2026 bug. Phase 4 puts over-payment behind the same gate.
function paymentDecisionMade() {
  return paymentBlockReason() === null;
}
// An ARRAY, always — a mixed bill is two rows, one per mode. Empty means there
// is nothing to record (Not paid yet, or nothing chosen). Sent as
// body.payments; the server also still accepts the older singular body.payment.
function currentBillPayments() {
  if (billPaymentChoice === "cash" || billPaymentChoice === "upi") return [{ mode: billPaymentChoice }];
  if (billPaymentChoice === "mixed") {
    const cash = n($("#bPayMixedCash").value);
    const upi = n($("#bPayMixedUpi").value);
    const out = [];
    // A zero leg is omitted rather than sent as a 0-amount row: recordPayment()
    // rejects a non-positive amount and would fail the WHOLE save for a customer
    // who simply paid all of it one way after the mixed box was opened.
    if (cash > 0) out.push({ mode: "cash", amount: cash, reference: null, received_at: null });
    if (upi > 0) out.push({ mode: "upi", amount: upi, reference: null, received_at: null });
    return out;
  }
  if (billPaymentChoice === "other") {
    const amount = n($("#bPayAmount").value);
    if (!amount || amount <= 0) return [];
    return [
      {
        mode: $("#bPayModeSel").value,
        amount,
        reference: $("#bPayRef").value || null,
        received_at: $("#bPayDate").value || null,
      },
    ];
  }
  return [];
}
function resetBillPayment() {
  billPaymentChoice = null;
  billPaymentAttention = false;
  $("#bPayAmount").value = "";
  $("#bPayRef").value = "";
  $("#bPayDate").value = "";
  $("#bPayModeSel").value = "cash";
  $("#bPayMixedCash").value = "";
  $("#bPayMixedUpi").value = "";
  renderBillPayment();
}
function draftFromDocument(document, lines, payments) {
  return {
    payments: payments || [],
    type: document.kind,
    no: document.number,
    date: document.doc_date,
    igst: !!document.interstate,
    incl: !!document.rate_inclusive,
    party: {
      name: document.party_name || "",
      addr: document.party_address || "",
      gstin: document.party_gstin || "",
      phone: document.party_phone || "",
      state: document.party_state || "",
      state_code: document.party_state_code || "",
    },
    consignee: {
      same: !document.consignee_name,
      name: document.consignee_name || "",
      addr: document.consignee_address || "",
      gstin: document.consignee_gstin || "",
      state: document.consignee_state || "",
      state_code: document.consignee_state_code || "",
    },
    transport_mode: document.transport_mode || "",
    payment_mode: document.payment_mode || "",
    place_of_supply: document.place_of_supply || "",
    lines: lines.map((l) => ({ item_id: l.item_id, desc: l.description, hsn: l.hsn, unit: l.unit, qty: l.qty, rate: l.rate, gst_rate: l.gst_rate })),
    disc: document.discount_value != null ? document.discount_value : document.discount_pct,
    disc_type: document.discount_type === "amount" ? "amount" : "pct",
    round: 1,
    note: document.note || "",
  };
}
// Printable content height for a page size/margin combo, at the 96 CSS-px/in
// browsers use for both screen and print layout: (pageHeightMm - 2*marginMm)
// * 96 / 25.4. A 1% safety margin is subtracted throughout: the height
// measured in shrinkToFit() comes from normal screen layout (see its comment
// on why), and Chrome's real print layout was measured to come out very
// slightly taller than that for the same content — small enough to not be
// visually meaningful, large enough that a scale computed right at the
// boundary (verified empirically: a scale of 0.9769 for one real A4
// tax-invoice test case, pre-A5) still printed 2 pages, not 1. The margin
// buys back that gap. Re-verified against real rendered A5 PDFs (1/3/7-item
// tax invoices) on the same 11 Aug 2026 pass that moved this to A5 — see
// build-log.md for the page counts.
function contentHeightPx(pageHeightMm, marginMm) {
  return (((pageHeightMm - 2 * marginMm) * 96) / 25.4) * 0.99;
}
// Every document — estimate, tax invoice, proforma — prints A5 portrait,
// 8mm margin (11 Aug 2026: A4 removed, the shop printer stays loaded with
// A5 only). One content-height ceiling for both templates now that they
// share page geometry; see shrinkToFit()'s own comment for what this
// number gates. A tax/proforma invoice is very likely to exceed it and
// paginate to a second page — that's expected and fine, not a bug to shrink
// away; see SHRINK_MIN_SCALE below.
const A5_CONTENT_HEIGHT_PX = contentHeightPx(210, 8);
// Below this, don't scale — paginate normally. A genuinely long document
// should be multi-page, not squeezed illegibly onto one. The A5 estimate
// (.sheet) is designed for A5 already and always uses this fixed floor,
// regardless of settings — do not change it and do not route it through
// invoiceShrinkFloor() below (12 Aug 2026: the owner asked specifically
// that the estimate stay untouched while the invoice's own floor dropped).
const SHRINK_MIN_SCALE = 0.92;
// Tax invoice / proforma (.inv) floor — a *setting*, not a constant, because
// A5 is roughly half A4's area (linearly, ~70%, not ~92%) for a template
// that was originally designed at A4, and how much smaller type the owner
// is willing to accept to save a page is a judgement call for him to make,
// not a number to bake in. Setup → Printing edits invoice_shrink_floor_pct; SETTINGS_DEFAULTS
// in src/server.js seeds it at "50". The 0.7 literal below is the unset/invalid fallback only
// and is unreachable in production because the setting is always seeded — it is deliberately
// NOT aligned to 0.5 here, because it sits beside shrinkToFit()/preparePrintDOM() and nothing
// in that path changes without a printer to re-verify on. See the project notes.
function invoiceShrinkFloor() {
  const pct = Number(SETTINGS.invoice_shrink_floor_pct);
  return isFinite(pct) && pct > 0 && pct <= 100 ? pct / 100 : 0.7;
}

// Shrink-to-fit for marginal overflow — tax/proforma (.inv) and the estimate
// (.sheet) both use this, just with different page geometry. #printBill is
// display:none outside of @media print (see .printable in style.css), so it
// has to be forced into real layout off-screen to get a height measurement
// at all — scrollHeight on a display:none element is always 0. CSS `zoom`
// (not `transform`) is used because transform is paint-only and does not
// change the box's layout height, so it would not affect pagination at all;
// zoom actually re-flows the element, which is what makes Chrome's print
// pipeline treat the content as smaller for page-break purposes too.
//
// `measureWidth` must match the real printed content width (page width minus
// its @page margin), not just the element's own CSS max-width, or the
// off-screen measurement reflows text at the wrong line length and under- or
// over-estimates the height that will actually print. `innerStyle`, when
// given, patches properties (e.g. padding) that differ between this
// element's normal on-screen rule and its @media print rule — a difference
// that wouldn't otherwise be picked up here, since @media print doesn't
// apply to this off-screen, not-actually-printing measurement.
//
// `el`'s parent is always a `.sheetwrap` (see doPrintBill below) — a 16px
// decorative screen-only frame, zeroed out at real print time by @media
// print's own `.sheetwrap` rule. That reset only fires under actual print
// media, not during this off-screen measurement, so without repeating it
// here `el` measured ~32px narrower than the page it's actually printed on
// (found 11 Aug 2026 while making the live preview match print: it was
// under-measuring, over-estimating wrapped height, and so scaling print
// output down more than the true content ever needed).
function shrinkToFit(box, el, measureWidth, innerStyle, maxHeightPx, minScale) {
  if (!el) return;
  el.style.zoom = "";
  const sheetwrap = box.querySelector(".sheetwrap");
  const prevBoxCss = box.style.cssText;
  const prevElCss = el.style.cssText;
  const prevSheetwrapCss = sheetwrap ? sheetwrap.style.cssText : null;
  box.style.cssText = `position:fixed;left:-99999px;top:0;display:block;visibility:visible;width:${measureWidth};margin:0;padding:0;background:none;border:0`;
  if (sheetwrap) sheetwrap.style.cssText = "padding:0;border:0;background:none";
  if (innerStyle) el.style.cssText = prevElCss + ";" + innerStyle;
  const height = el.scrollHeight;
  box.style.cssText = prevBoxCss;
  el.style.cssText = prevElCss;
  if (sheetwrap) sheetwrap.style.cssText = prevSheetwrapCss;
  if (height <= maxHeightPx) return;
  const scale = maxHeightPx / height;
  if (scale >= minScale) el.style.zoom = scale;
}

// Everything doPrintBill() needs to get #printBill into its final,
// print-ready state — split out so the headless/server print path (see
// tryAutoPrint() below, Phase 5) can drive the exact same DOM prep without
// the interactive window.print() call it has no dialog to show for. Puppeteer
// calls page.pdf() straight after this, which renders under print media
// (same as @media print here) regardless of whether window.print() ever ran.
function preparePrintDOM(d) {
  const taxed = isTaxed(d.type);
  $("#printBill").innerHTML = `<div class="sheetwrap">${documentHTML(d, true)}</div>`;
  setPage("size:A5 portrait;margin:8mm");
  const box = $("#printBill");
  if (taxed) {
    shrinkToFit(box, box.querySelector(".inv"), A5_TRUE_WIDTH_MM + "mm", null, A5_CONTENT_HEIGHT_PX, invoiceShrinkFloor());
  } else {
    // .sheet's screen padding (15mm 12mm 10mm) is heavier than its print
    // padding (6mm 5mm, see style.css's @media print block) — patched in via
    // innerStyle so the off-screen measurement matches what will print, not
    // what's on screen right now.
    shrinkToFit(box, box.querySelector(".sheet"), A5_TRUE_WIDTH_MM + "mm", "padding:6mm 5mm", A5_CONTENT_HEIGHT_PX, SHRINK_MIN_SCALE);
  }
  document.body.classList.add("p-bill");
}
function doPrintBill(d) {
  preparePrintDOM(d);
  window.print();
  setTimeout(() => {
    document.body.classList.remove("p-bill");
    const inv = $("#printBill .inv");
    const sheet = $("#printBill .sheet");
    if (inv) inv.style.zoom = "";
    if (sheet) sheet.style.zoom = "";
  }, 400);
}

// One click, no dialog (Phase 5): asks the server to render + archive + print
// a saved document (POST /api/documents/:id/print — see src/pdf.js). Never
// awaited by its callers — the document is already safely saved by the time
// this runs, so a slow or failed print should not hold up the rest of the
// UI. printed:false still means the PDF made it to the archive (the server
// writes it before attempting to print), so the failure toast always points
// at "Print via browser" rather than "try saving again".
async function silentPrint(documentId, label) {
  try {
    const result = await fetchJSON(`/api/documents/${documentId}/print`, { method: "POST" });
    if (result.printed) {
      toast(`${label} sent to the printer`);
      return true;
    } else {
      toast(`${label}: saved to PDF, but printing failed (${result.printError || "printer error"}). Use Print via browser.`, true);
      return false;
    }
  } catch (err) {
    toast(`${label}: could not generate the PDF (${err.message || "unknown error"}). Use Print via browser.`, true);
    return false;
  }
}

// Headless server-side print entry point (Phase 5). src/pdf.js navigates a
// puppeteer-core page to /?autoprint=<documentId>, waits for the
// data-print-ready/data-print-error attribute below, then calls page.pdf()
// itself — this page never calls window.print() on this path. Runs after the
// normal boot() below so SETTINGS/ITEMS (documentHTML()/effectiveHsn() both
// read them) are already loaded, exactly as they are for an interactive
// reprint.
async function tryAutoPrint() {
  const id = new URLSearchParams(location.search).get("autoprint");
  if (!id) return;
  try {
    const { document: doc, lines, payments } = await fetchJSON(`/api/documents/${id}`);
    preparePrintDOM(draftFromDocument(doc, lines, payments));
    document.body.setAttribute("data-print-ready", "1");
  } catch (err) {
    document.body.setAttribute("data-print-error", (err && err.message) || "print failed");
  }
}

/* ============================ bill page ============================ */
// Returns the linked item when a line's GST% has been edited away from that
// item's own stored rate, else null. All current stock is 18% (confirmed
// with the accountant 7 Aug) — a mismatch here is almost always a typo, not
// a judgement call, so it's surfaced as a warning rather than silently
// allowed or blocked outright (the operator can still save past it).
function lineGstMismatch(l) {
  if (!l.item_id) return null;
  const item = ITEMS.find((x) => x.id === l.item_id);
  if (!item) return null;
  return n(l.gst_rate) !== n(item.gst_rate) ? item : null;
}
function gstMismatchLines() {
  return draft.lines.map((l, i) => ({ l, i, item: lineGstMismatch(l) })).filter((x) => x.item);
}
function gstWarnMarkup(item) {
  return `<span class="gst-warn" title="Stock item is set to ${esc(n(item.gst_rate))}% GST — this line is billed at a different rate" style="color:var(--stamp);font-weight:700;margin-left:3px;cursor:help">⚠</span>`;
}
// A linked item with no sale price on file. Found while checking what
// billing actually does with one (feedback pass, 12 Aug 2026): addLine()
// used to fall back to landing price (item.cost) with only a bare warning
// triangle — a plausible-looking number an operator could accept without
// ever knowing it was cost, not a sale price, and this is the screen tax
// invoices get raised from. Corrected same day: rate defaults to 0,
// and the line states the reason in plain text, not just a tooltip. Warning,
// not a block — the operator can still type a rate and save.
function lineNoSalePrice(l) {
  if (!l.item_id) return null;
  const item = ITEMS.find((x) => x.id === l.item_id);
  if (!item) return null;
  return item.sale == null || n(item.sale) === 0 ? item : null;
}
function renderLines() {
  const tax = isTaxed(draft.type);
  document.body.classList.toggle("taxmode", tax);
  $$(".taxonly").forEach((el) => (el.style.display = tax ? "" : "none"));
  const tb = $("#lineBody");
  tb.innerHTML =
    draft.lines
      .map((l, i) => {
        const mismatchItem = tax ? lineGstMismatch(l) : null;
        const gstStyle = mismatchItem ? ' style="border-color:var(--stamp);background:#fdf0f0"' : "";
        const noSaleItem = lineNoSalePrice(l);
        const rateStyle = noSaleItem ? ' style="border-color:var(--stamp);background:#fdf0f0"' : "";
        return `<tr class="li-desc">
    <td colspan="6"><input data-li="${i}" data-k="desc" value="${esc(l.desc)}" placeholder="Particulars">${noSaleItem ? '<div class="li-warn">⚠ no sale price on file — check the rate</div>' : ""}</td>
  </tr>
  <tr class="li-fields">
    ${tax ? `<td class="taxonly"><input data-li="${i}" data-k="hsn" value="${esc(l.hsn || "")}"></td>` : ""}
    <td><input data-li="${i}" data-k="qty" type="number" step="any" value="${esc(l.qty)}"></td>
    <td><input data-li="${i}" data-k="rate" type="number" step="any" value="${esc(l.rate)}"${rateStyle}></td>
    ${tax ? `<td class="taxonly"><input data-li="${i}" data-k="gst_rate" type="number" step="any" value="${esc(l.gst_rate)}"${gstStyle}>${mismatchItem ? gstWarnMarkup(mismatchItem) : ""}</td>` : ""}
    <td class="num">${inr(n(l.qty) * n(l.rate), true)}</td>
    <td><button class="btn link" data-del="${i}">×</button></td>
  </tr>`;
      })
      .join("") || `<tr><td colspan="7" class="muted" style="padding:14px 8px">No items yet. Search above, or press Enter for a blank line.</td></tr>`;
  renderPreview();
}
function addLine(item) {
  if (item) {
    draft.lines.push({
      item_id: item.id,
      desc: [item.brand, item.description].filter(Boolean).join(" ").trim() || item.description,
      hsn: item.hsn || "",
      unit: item.unit || "Nos",
      qty: 1,
      rate: n(item.sale) || 0,
      gst_rate: item.gst_rate == null ? Number(SETTINGS.gst_default) || 18 : item.gst_rate,
    });
  } else {
    draft.lines.push({ item_id: null, desc: "", hsn: "", unit: "Nos", qty: 1, rate: 0, gst_rate: Number(SETTINGS.gst_default) || 18 });
  }
  renderLines();
}
function searchItems(q, limit) {
  q = q.trim().toLowerCase();
  if (!q) return [];
  const parts = q.split(/\s+/);
  return ITEMS.filter((it) => {
    if (it.archived) return false;
    const hay = [it.description, it.brand, it.category, it.hsn].join(" ").toLowerCase();
    return parts.every((p) => hay.includes(p));
  }).slice(0, limit || 12);
}
function renderPick() {
  const box = $("#pickRes");
  if (!pickList.length) {
    box.style.display = "none";
    return;
  }
  box.innerHTML = pickList
    .map(
      (it, i) => `<div data-pi="${i}" class="${i === pickIdx ? "sel" : ""}">
    <div><b>${esc(it.description)}</b> ${it.brand ? `— ${esc(it.brand)}` : ""}</div>
    <div class="r2">${esc(it.category)} · in stock ${inr(it.qty)} · sale ₹${inr(it.sale, true)}${it.hsn ? ` · HSN ${esc(it.hsn)}` : ""}</div>
  </div>`
    )
    .join("");
  box.style.display = "block";
}
function closePick() {
  pickList = [];
  pickIdx = -1;
  $("#pickRes").style.display = "none";
}

function showBillError(msg) {
  $("#billSaveErrorMsg").textContent = msg;
  $("#billSaveError").style.display = "block";
}
function hideBillError() {
  $("#billSaveError").style.display = "none";
}
function renderLastBillCard() {
  if (!lastSaved) {
    $("#lastBillCard").style.display = "none";
    return;
  }
  const t = totals(lastSaved);
  const suffix = { none: " · not printed", printing: " · printing…", printed: " · printed", failed: " · printing failed" }[lastSaved.printState] || "";
  $("#lastBillInfo").textContent = `${kindLabel(lastSaved.type)} ${lastSaved.no} · ₹${inr(t.total, true)}${lastSaved.party.name ? " · " + lastSaved.party.name : ""}${suffix}`;
  const card = $("#lastBillCard");
  const heading = $("#lastBillCard h3");
  if (lastSaved.printState === "failed") {
    card.style.borderColor = "var(--amber)";
    card.style.background = "var(--amber-bg)";
    heading.style.color = "var(--amber)";
  } else {
    card.style.borderColor = "var(--green)";
    card.style.background = "";
    heading.style.color = "var(--green)";
  }
  card.style.display = "block";
}

async function saveBill(opts) {
  const wantPrint = !(opts && opts.print === false);
  if (!draft.lines.length) return toast("Add at least one item first", true);
  if (!paymentDecisionMade()) {
    billPaymentAttention = true;
    renderBillPayment();
    $("#bPayCard").scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  if (isTaxed(draft.type)) {
    const mismatches = gstMismatchLines();
    if (mismatches.length) {
      const detail = mismatches
        .map(({ l, i, item }) => `Line ${i + 1} "${l.desc}" — billed at ${n(l.gst_rate)}%, stock item "${item.description}" is set to ${n(item.gst_rate)}%`)
        .join("\n");
      const ok = confirm(
        `${mismatches.length} line${mismatches.length === 1 ? "" : "s"} on this ${kindLabel(draft.type).toLowerCase()} ${mismatches.length === 1 ? "doesn't" : "don't"} match the stock item's GST rate:\n\n${detail}\n\nSave anyway?`
      );
      if (!ok) return;
    }
    const missing = draft.lines.filter((l) => l.desc && !effectiveHsn(l));
    if (missing.length) {
      const ok = confirm(
        `${missing.length} line${missing.length === 1 ? "" : "s"} on this ${kindLabel(draft.type).toLowerCase()} ${missing.length === 1 ? "has" : "have"} no HSN, even after the category default in Setup:\n\n${missing.map((l) => "- " + l.desc).join("\n")}\n\nSave anyway?`
      );
      if (!ok) return;
    }
  }
  hideBillError();
  const saveBtn = wantPrint ? $("#btnSave") : $("#btnSaveNoPrint");
  const otherSaveBtn = wantPrint ? $("#btnSaveNoPrint") : $("#btnSave");
  const saveBtnLabel = saveBtn.textContent;
  saveBtn.disabled = true;
  saveBtn.textContent = "Saving…";
  otherSaveBtn.disabled = true;
  const same = !draft.consignee || draft.consignee.same;
  const payload = {
    kind: draft.type,
    idempotency_key: draft.saveKey,
    doc_date: draft.date,
    party_name: draft.party.name || null,
    party_address: draft.party.addr || null,
    party_gstin: draft.party.gstin || null,
    party_phone: draft.party.phone || null,
    party_state: draft.party.state || null,
    party_state_code: draft.party.state_code || null,
    consignee_name: same ? null : draft.consignee.name || null,
    consignee_address: same ? null : draft.consignee.addr || null,
    consignee_gstin: same ? null : draft.consignee.gstin || null,
    consignee_state: same ? null : draft.consignee.state || null,
    consignee_state_code: same ? null : draft.consignee.state_code || null,
    transport_mode: draft.transport_mode || null,
    payment_mode: draft.payment_mode || null,
    place_of_supply: draft.place_of_supply || null,
    rate_inclusive: draft.incl,
    interstate: draft.igst,
    discount_type: draft.disc_type === "amount" ? "amount" : "pct",
    discount_value: n(draft.disc),
    round: Number(draft.round) === 1,
    note: draft.note || null,
    lines: draft.lines.map((l) => ({
      item_id: l.item_id || null,
      description: l.desc,
      hsn: l.hsn || null,
      unit: l.unit || "Nos",
      qty: n(l.qty),
      rate: n(l.rate),
      gst_rate: n(l.gst_rate),
    })),
    payments: currentBillPayments(),
  };
  try {
    const { document: saved } = await fetchJSON("/api/documents", { method: "POST", body: JSON.stringify(payload) });
    await loadItems();
    // EVERY payment row the server recorded, not just the first. This is not
    // cosmetic: $("#btnPrintLastBrowser") prints `lastSaved` DIRECTLY through
    // doPrintBill(), and documentHTML() renders its payment block from
    // lastSaved.payments. Keep only one row here and "Print via browser" puts
    // a mixed bill on the customer's copy showing half the money received and
    // a wrong balance due. The silent-print path is unaffected — silentPrint()
    // re-renders server-side from the database — which is exactly the
    // one-path-right-its-twin-wrong shape this codebase keeps producing.
    lastSaved = Object.assign({}, draft, { no: saved.number, id: saved.id, payments: saved.payments || [], printState: wantPrint && !saved.duplicate ? "printing" : "none" });
    renderLastBillCard();
    if (saved.duplicate) {
      // The server recognized this as a retry of a bill it already saved
      // (FIX 2) — the original click's own save-and-print already ran, so
      // firing silentPrint() again here would just be a second physical
      // print of the same bill. State plainly that nothing new happened.
      toast(`Bill ${saved.number} was already saved — nothing new was created. Find it in Saved Bills and use Print if you need another copy.`);
    } else {
      toast(wantPrint ? `Bill ${saved.number} saved · stock reduced` : `Bill ${saved.number} saved · stock reduced · not printed`);
      // Print the document that was actually just saved — never the mutable
      // draft — so the assigned number is always what leaves the printer. The
      // draft is reset to blank below regardless, so even the (separately
      // labelled, clearly "not saved") draft-print button can't be mistaken
      // for this one afterwards: there's nothing left in it to print. Not
      // awaited — see silentPrint()'s own comment.
      if (wantPrint) {
        silentPrint(saved.id, `Bill ${saved.number}`).then((ok) => {
          if (lastSaved && lastSaved.id === saved.id) {
            lastSaved.printState = ok ? "printed" : "failed";
            renderLastBillCard();
          }
        });
      }
    }
    const keepType = draft.type;
    newDraft();
    draft.type = keepType;
    bindDraft();
    resetBillPayment();
    renderLines();
    renderStock();
    renderSummary();
  } catch (e) {
    showBillError(e.message || "Could not save the bill. Check the connection and try again.");
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = saveBtnLabel;
    otherSaveBtn.disabled = false;
  }
}
async function cancelLastBill() {
  if (!lastSaved || !lastSaved.id) return;
  if (!confirm(`Cancel bill ${lastSaved.no} and put the stock back?`)) return;
  try {
    await fetchJSON(`/api/documents/${lastSaved.id}/cancel`, { method: "POST", body: JSON.stringify({ reason: "cancelled same session" }) });
    await loadItems();
    toast("Bill cancelled · stock restored");
    lastSaved = null;
    renderLastBillCard();
    renderStock();
    renderSummary();
    renderBills();
  } catch (e) {
    toast(e.message || "Could not cancel the bill", true);
  }
}
function bindDraft() {
  $("#bType").value = draft.type;
  $("#bDate").value = draft.date;
  $("#bIgst").checked = !!draft.igst;
  $("#bIncl").checked = !!draft.incl;
  $("#pName").value = draft.party.name;
  $("#pPhone").value = draft.party.phone;
  $("#pAddr").value = draft.party.addr;
  $("#pGstin").value = draft.party.gstin;
  $("#pState").value = draft.party.state || "";
  $("#pStateCode").value = draft.party.state_code || "";
  $("#bTransport").value = draft.transport_mode || "";
  $("#bPayMode").value = draft.payment_mode || "";
  $("#bPlaceSupply").value = draft.place_of_supply || "";
  $("#cnSame").checked = draft.consignee.same !== false;
  $("#cnName").value = draft.consignee.name || "";
  $("#cnAddr").value = draft.consignee.addr || "";
  $("#cnGstin").value = draft.consignee.gstin || "";
  $("#cnState").value = draft.consignee.state || "";
  $("#cnStateCode").value = draft.consignee.state_code || "";
  $("#cnFields").style.display = draft.consignee.same === false ? "" : "none";
  $("#bDisc").value = draft.disc;
  $("#bDiscType").value = draft.disc_type || "pct";
  $("#bRound").value = draft.round;
  $("#bNote").value = draft.note;
  $("#igstWrap").style.display = isTaxed(draft.type) ? "" : "none";
}

/* ============================ stock ============================ */
function brands() {
  return Array.from(new Set(ITEMS.map((i) => i.brand).filter(Boolean))).sort();
}
function fillSelect(el, list, allLabel) {
  const cur = el.value;
  el.innerHTML = `<option value="">${allLabel}</option>` + list.map((v) => `<option>${esc(v)}</option>`).join("");
  if (list.indexOf(cur) >= 0) el.value = cur;
}
function stockFiltered() {
  const q = $("#sSearch").value.trim().toLowerCase(),
    cat = $("#sCat").value,
    br = $("#sBrand").value,
    show = $("#sShow").value;
  return ITEMS.filter((it) => {
    if (show === "archived") return !!it.archived;
    if (it.archived) return false;
    if (cat && it.category !== cat) return false;
    if (br && it.brand !== br) return false;
    if (q && ![it.description, it.brand, it.category, it.hsn].join(" ").toLowerCase().includes(q)) return false;
    if (show === "instock" && n(it.qty) <= 0) return false;
    if (show === "zero" && n(it.qty) > 0) return false;
    if (show === "nocost" && n(it.cost) > 0) return false;
    // Items that cannot be billed properly until someone prices them
    // (feedback pass, 12 Aug 2026) — qty-gated the same way "no cost"
    // effectively is via the flag ternary below: an item with zero stock
    // has nothing to sell yet regardless of price, so it's not this filter's
    // concern.
    if (show === "nosale" && !(n(it.qty) > 0 && n(it.sale) <= 0)) return false;
    if (show === "nohsn" && it.hsn) return false;
    if (show === "stillmrp" && !(it.mrp != null && it.sale != null && Math.abs(n(it.sale) - n(it.mrp)) < 0.005)) return false;
    if (show === "old" && !(it.purchase_year && parseInt(it.purchase_year, 10) <= 2023)) return false;
    return true;
  });
}
// Unsaved "Add item" draft — not in ITEMS, not in the database. Nothing is
// POSTed until the description is non-empty (feedback pass, 11 Aug 2026: a
// single accidental click used to persist a real row with the placeholder
// description "New item" — one such row is archived in the live data from
// exactly that). draftRowHTML() is prepended ahead of the filtered list in
// renderStock() so it stays visible regardless of the current filters.
let draftItem = null;
function draftRowHTML() {
  return `<tr style="background:var(--amber-bg)">
    <td></td>
    <td><input id="draftDesc" placeholder="Description — required to save" value="${esc(draftItem.desc)}"></td>
    <td><input id="draftBrand" placeholder="Brand" value="${esc(draftItem.brand)}" list="brandList"></td>
    <td><select id="draftCat">${CATS.map((c) => `<option${c === draftItem.cat ? " selected" : ""}>${c}</option>`).join("")}</select></td>
    <td colspan="7" class="muted">Type a description, then click away to save — nothing is written until then.</td>
    <td><button class="btn link" id="draftCancel">cancel</button></td>
  </tr>`;
}
function renderStock() {
  fillSelect($("#sCat"), CATS, "All categories");
  fillSelect($("#sBrand"), brands(), "All brands");
  fillSelect($("#oCat"), CATS, "All categories");
  fillSelect($("#oBrand"), brands(), "All brands");
  const dl = $("#brandList");
  if (dl) dl.innerHTML = Array.from(new Set(SEED_BRANDS.concat(brands()))).map((b) => `<option value="${esc(b)}">`).join("");

  const list = stockFiltered();
  const validIds = new Set(ITEMS.map((i) => i.id));
  Array.from(stockSel).forEach((id) => {
    if (!validIds.has(id)) stockSel.delete(id);
  });
  $("#stockBody").innerHTML = (draftItem ? draftRowHTML() : "") + list
    .map((it) => {
      const q = n(it.qty);
      // Both landing-price and sale-price gaps are shown when they apply —
      // one hiding the other would bury a real "can't be billed" problem
      // behind a "can't compute margin" one, or vice versa (feedback pass,
      // 12 Aug 2026: "no sale price" added alongside the existing "no cost").
      let flag;
      if (it.archived) flag = `<span class="pill other">archived</span>`;
      else if (q <= 0) flag = `<span class="pill zero">${q < 0 ? "neg" : "nil"}</span>`;
      else {
        const flags = [];
        if (n(it.cost) <= 0) flags.push(`<span class="pill warn">no landing price</span>`);
        if (n(it.sale) <= 0) flags.push(`<span class="pill warn">no sale price</span>`);
        flag = flags.join(" ");
      }
      return `<tr${it.archived ? ' style="opacity:.55"' : ""}>
      <td><input type="checkbox" data-schk="${it.id}"${stockSel.has(it.id) ? " checked" : ""}></td>
      <td><input data-id="${it.id}" data-field="description" value="${esc(it.description)}"> ${flag}</td>
      <td><input data-id="${it.id}" data-field="brand" value="${esc(it.brand || "")}" list="brandList"></td>
      <td><select data-id="${it.id}" data-field="category">${CATS.map((c) => `<option${c === it.category ? " selected" : ""}>${c}</option>`).join("")}</select></td>
      <td><input data-id="${it.id}" data-field="hsn" value="${esc(it.hsn || "")}"></td>
      <td>${inr(q)} <button class="btn link" data-adjust="${it.id}">adjust</button></td>
      <td><input data-id="${it.id}" data-price="cost" type="number" step="any" value="${it.cost == null ? "" : it.cost}"></td>
      <td><div class="pricecell"><input data-id="${it.id}" data-price="sale" type="number" step="any" value="${it.sale == null ? "" : it.sale}"><button class="btn link" data-hist="${it.id}" title="Price history">▾</button></div></td>
      <td><input data-id="${it.id}" data-field="gst_rate" type="number" step="any" value="${it.gst_rate}"></td>
      <td><input data-id="${it.id}" data-field="purchase_year" value="${esc(it.purchase_year || "")}" placeholder="2024"></td>
      <td class="num">${inr(q * n(it.cost))}</td>
      <td>${it.archived ? `<button class="btn link" data-unarchive="${it.id}">restore</button>` : `<button class="btn link" data-archive="${it.id}">archive</button>`}</td>
    </tr>`;
    })
    .join("");
  $("#stockEmpty").style.display = ITEMS.length ? "none" : "block";
  const units = list.reduce((a, b) => a + n(b.qty), 0);
  const val = list.reduce((a, b) => a + n(b.qty) * n(b.cost), 0);
  $("#stockCount").textContent = `${list.length} of ${ITEMS.length} items shown · ${inr(units)} units · ₹${inr(val)} at landing price`;
  $("#sSelCount").textContent = stockSel.size;
  $("#sHeadChk").checked = list.length > 0 && list.every((it) => stockSel.has(it.id));
  renderOffer();
}
function replaceItem(item) {
  const i = ITEMS.findIndex((x) => x.id === item.id);
  if (i >= 0) ITEMS[i] = item;
  else ITEMS.unshift(item);
}

/* ============================ vendor offer ============================ */
function offerFiltered() {
  const q = $("#oSearch").value.trim().toLowerCase(),
    cat = $("#oCat").value,
    br = $("#oBrand").value;
  const mq = n($("#oMinQty").value),
    mv = n($("#oMinVal").value);
  return ITEMS.filter((it) => {
    if (it.archived) return false;
    if (cat && it.category !== cat) return false;
    if (br && it.brand !== br) return false;
    if (q && ![it.description, it.brand, it.category].join(" ").toLowerCase().includes(q)) return false;
    if (n(it.qty) < mq) return false;
    if (n(it.qty) * n(it.cost) < mv) return false;
    return true;
  });
}
function renderOffer() {
  const list = offerFiltered(),
    pct = n($("#oPct").value) / 100;
  $("#offerBody").innerHTML = list
    .map((it) => {
      const cv = n(it.qty) * n(it.cost);
      return `<tr>
      <td><input type="checkbox" data-ochk="${it.id}"${offerSel.has(it.id) ? " checked" : ""}></td>
      <td>${esc(it.description)}</td><td>${esc(it.brand || "")}</td>
      <td><span class="pill ${CATCLASS[it.category] || "other"}">${esc(it.category)}</span></td>
      <td class="num">${inr(it.qty)}</td><td class="num">${inr(it.cost)}</td>
      <td class="num">${inr(cv)}</td><td class="num">${inr(cv * pct)}</td></tr>`;
    })
    .join("");
  $("#offerEmpty").style.display = list.length ? "none" : "block";
  const sel = ITEMS.filter((i) => offerSel.has(i.id));
  const u = sel.reduce((a, b) => a + n(b.qty), 0),
    cv = sel.reduce((a, b) => a + n(b.qty) * n(b.cost), 0);
  $("#oSummary").textContent = sel.length
    ? `${sel.length} line${sel.length === 1 ? "" : "s"} selected · ${inr(u)} units · ₹${inr(cv)} at landing price · ₹${inr(cv * pct)} at offer`
    : "Nothing selected yet";
}
function offerRows() {
  return ITEMS.filter((i) => offerSel.has(i.id));
}
function printOffer() {
  const rows = offerRows();
  if (!rows.length) return toast("Select some lines first", true);
  const pct = n($("#oPct").value) / 100,
    c = SETTINGS;
  const u = rows.reduce((a, b) => a + n(b.qty), 0),
    cv = rows.reduce((a, b) => a + n(b.qty) * n(b.cost), 0);
  const byCat = {};
  rows.forEach((r) => {
    byCat[r.category] = byCat[r.category] || { u: 0, cv: 0 };
    byCat[r.category].u += n(r.qty);
    byCat[r.category].cv += n(r.qty) * n(r.cost);
  });
  $("#printList").innerHTML = `<div class="listsheet">
    <h1>${esc(c.shop_name || "")}</h1>
    <div class="lh">${esc(c.shop_address || "")} · ${esc(c.shop_mobile || "")}</div>
    <h2>Bulk stock offer${$("#oVendor").value ? " — " + esc($("#oVendor").value) : ""}</h2>
    <div class="lh" style="text-align:left">Date ${esc(dmy($("#oDate").value || todayISO()))} · Offer rate ${n($("#oPct").value)}% of landing price · Lot offered as a whole</div>
    <table><thead><tr><th>#</th><th>Particulars</th><th>Brand</th><th>Category</th>
      <th class="num">Qty</th><th class="num">Landing ₹</th><th class="num">Landing value ₹</th><th class="num">Offer ₹</th></tr></thead>
      <tbody>${rows
        .map((r, i) => {
          const v = n(r.qty) * n(r.cost);
          return `<tr><td>${i + 1}</td><td>${esc(r.description)}</td>
        <td>${esc(r.brand || "")}</td><td>${esc(r.category)}</td><td class="num">${inr(r.qty)}</td>
        <td class="num">${inr(r.cost)}</td><td class="num">${inr(v)}</td><td class="num">${inr(v * pct)}</td></tr>`;
        })
        .join("")}
        <tr class="tot"><td colspan="4">Total — ${rows.length} lines</td><td class="num">${inr(u)}</td><td></td>
          <td class="num">${inr(cv)}</td><td class="num">${inr(cv * pct)}</td></tr></tbody></table>
    <h2>Summary by category</h2>
    <table><thead><tr><th>Category</th><th class="num">Units</th><th class="num">Landing value ₹</th><th class="num">Offer ₹</th></tr></thead>
      <tbody>${Object.keys(byCat)
        .map((k) => `<tr><td>${esc(k)}</td><td class="num">${inr(byCat[k].u)}</td>
        <td class="num">${inr(byCat[k].cv)}</td><td class="num">${inr(byCat[k].cv * pct)}</td></tr>`)
        .join("")}</tbody></table>
    <div class="meta"><div>Quantities as per stock records on ${esc(dmy(todayISO()))}. Subject to physical verification at collection.</div>
      <div>For ${esc(c.shop_name || "")} — authorised signatory</div></div>
  </div>`;
  setPage("size:A4 landscape;margin:10mm");
  document.body.classList.add("p-list");
  window.print();
  setTimeout(() => document.body.classList.remove("p-list"), 400);
}
async function saveOffer() {
  const rows = offerRows();
  if (!rows.length) return toast("Select some lines first", true);
  const pct = n($("#oPct").value);
  try {
    await fetchJSON("/api/vendor-offers", {
      method: "POST",
      body: JSON.stringify({
        vendor: $("#oVendor").value || null,
        offer_date: $("#oDate").value || todayISO(),
        offer_pct: pct,
        lines: rows.map((r) => ({ item_id: r.id, description: r.description, brand: r.brand, category: r.category, qty: r.qty, cost_at_offer: r.cost })),
      }),
    });
    toast("Offer saved to records");
  } catch (e) {
    toast(e.message || "Could not save the offer", true);
  }
}

/* ============================ bills page ============================ */
async function renderBills() {
  const params = new URLSearchParams();
  const ty = $("#blType").value,
    q = $("#blSearch").value.trim(),
    f = $("#blFrom").value,
    t = $("#blTo").value;
  if (ty) params.set("kind", ty);
  if (q) params.set("q", q);
  if (f) params.set("from", f);
  if (t) params.set("to", t);
  try {
    const { documents } = await fetchJSON("/api/documents?" + params.toString());
    lastBillsList = documents;
  } catch (e) {
    toast("Could not load saved bills", true);
    return;
  }
  const list = lastBillsList;
  $("#billsBody").innerHTML = list
    .map((b) => {
      const balance = n(b.total) - n(b.received || 0);
      const refundDue = n(b.refund_due || 0);
      return `<tr${b.status === "cancelled" ? ' style="opacity:.5"' : ""}>
    <td>${b.kind === "TAX" ? '<span class="pill tyre">Tax</span>' : b.kind === "PROFORMA" ? '<span class="pill batt">Proforma</span>' : '<span class="pill other">Est</span>'}</td>
    <td><b>${esc(b.number)}</b>${b.status === "cancelled" ? ' <span class="pill zero">cancelled</span>' : ""}</td>
    <td>${esc(dmy(b.doc_date))}</td><td>${esc(b.party_name || "—")}</td>
    <td class="num">${b.line_count}</td><td class="num">${inr(b.total, true)}</td>
    <td class="num">${
      b.status === "cancelled"
        ? refundDue > 0.01
          ? `<span class="pill warn" title="Money was received against this bill before it was cancelled">Refund due ₹${inr(refundDue, true)}</span>`
          : "—"
        : `<span${balance > 0.01 ? ' style="color:var(--stamp);font-weight:700"' : ""}>${inr(balance, true)}</span>`
    }</td>
    <td class="bill-actions">
        <button class="btn ghost sm" data-reprint="${b.id}">Print</button>
        <button class="btn quiet" data-reprint-browser="${b.id}" title="Print via browser instead">browser</button>
        ${b.status === "cancelled" ? "" : `<button class="btn ghost sm" data-pay="${b.id}">Pay</button><button class="btn link" data-voidb="${b.id}" title="Cancel this bill and put the stock back">Void</button>`}
    </td></tr>`;
    })
    .join("");
  $("#billsEmpty").style.display = list.length ? "none" : "block";
}

/* ============================ summary ============================ */
/* today's margin — Summary tab. Calls src/margin.js through
   GET /api/reports/realised-margin with today as both ends of the range,
   which is the SAME computation src/dailySummary.js puts in the 8pm email,
   so this card and that email can never show different numbers. If this
   arithmetic ever appears in this file, it is wrong: the client's job here
   is to lay out figures the server computed once.

   Wording is fixed by the same decision as the email (18 Aug 2026): value of
   goods sold, cost of those goods, difference. Never the word "profit", and
   never a verdict on the day — this is margin on goods sold and it carries
   no rent, no wages and no electricity. */
function renderTodayMargin() {
  const box = $("#marginTodayBox");
  const d = todayISO();
  fetchJSON(`/api/reports/realised-margin?from=${d}&to=${d}`)
    .then((r) => {
      const t = r.totals || {};
      if (!r.reconciled) {
        box.innerHTML = `<p style="color:var(--stamp);font-weight:600">Today's margin could not be checked against the saved bills, so it is not shown. The bills themselves are fine — this needs looking at.</p>`;
        return;
      }
      if (!t.documents || !t.units) {
        box.innerHTML = `<p class="muted">Nothing with a landing price has been billed today yet, so there is nothing to measure.</p>`;
        return;
      }
      const taxInv = Math.max(0, t.revenue - r.estimates.revenue);
      const u = r.unmeasured || { lines: 0, revenue: 0 };
      box.innerHTML = `
        <div class="stat">
          <div class="b"><div class="k">Value of goods sold</div><div class="v">₹${inr(t.revenue)}</div><div class="n">before tax, after discount</div></div>
          <div class="b"><div class="k">Cost of those goods</div><div class="v">₹${inr(t.cost)}</div><div class="n">landing price at the time each was sold</div></div>
          <div class="b"><div class="k">Difference</div><div class="v">₹${inr(t.margin)}</div><div class="n">${t.marginPct == null ? "—" : t.marginPct.toFixed(1) + "% of the value sold"}</div></div>
        </div>
        <p class="muted" style="margin-top:11px">On estimates ₹${inr(r.estimates.revenue)} · on tax invoices ₹${inr(taxInv)} · ${inr(t.units)} unit${t.units === 1 ? "" : "s"} across ${inr(t.documents)} bill${t.documents === 1 ? "" : "s"}.</p>
        ${
          u.lines
            ? `<p class="muted" style="color:var(--stamp)">${inr(u.lines)} line${u.lines === 1 ? "" : "s"} worth ₹${inr(u.revenue)} ${u.lines === 1 ? "has" : "have"} no landing price on record and ${u.lines === 1 ? "is" : "are"} not counted above.</p>`
            : `<p class="muted">Every line billed today has a landing price on record.</p>`
        }`;
    })
    .catch(() => {
      box.innerHTML = `<p class="muted">Could not load today's margin.</p>`;
    });
}

/* The ONE computation of how much of the commissioning stock is still on the
   shelves. The Summary tab's "Against the opening stock" card calls this. A
   second copy would be free to drift from the first, and a parallel copy that
   diverges is this project's signature defect — six incidents and counting.

   Takes the already-filtered live (non-archived) items so both callers are
   looking at the same population, rather than each deciding for itself what
   counts. Matching is by source_sheet, which means anything bought or created
   after set-up is deliberately NOT in `nowUnits`/`nowCost`: this measures how
   much of the opening stock is left, not total stock on hand. Callers that
   show it to someone must say so. */
/* Total stock actually on the shelves, whatever its provenance. Separate from
   baselineTotals() on purpose: that one answers "how much of the OPENING stock
   is left", this one answers "how much is there", and against the real
   inventory those are different numbers — 26 lines carrying 259 units were
   created after commissioning and match no baseline sheet. Every screen that
   shows stock on hand calls this, so no two of them can ever disagree about
   how much stock exists. */
function stockOnHand(live) {
  return {
    units: live.reduce((a, b) => a + n(b.qty), 0),
    cost: live.reduce((a, b) => a + n(b.qty) * n(b.cost), 0),
    sale: live.reduce((a, b) => a + n(b.qty) * n(b.sale), 0),
  };
}

function baselineTotals(live) {
  let baselineUnits = 0,
    baselineCost = 0,
    nowUnits = 0,
    nowCost = 0;
  const rows = BASELINE.map((b) => {
    const it = live.filter((x) => x.source_sheet === b.sheet);
    const u = it.reduce((a, c) => a + n(c.qty), 0),
      cv = it.reduce((a, c) => a + n(c.qty) * n(c.cost), 0);
    baselineUnits += b.units;
    baselineCost += b.cost;
    nowUnits += u;
    nowCost += cv;
    return { g: b.g, baseUnits: b.units, baseCost: b.cost, nowUnits: u, nowCost: cv };
  });
  return { rows, baselineUnits, baselineCost, nowUnits, nowCost };
}

/* Per-category totals over the same live (non-archived) items the two helpers
   above take. Extracted in Phase 7 from renderSummary()'s "By category" block,
   because a second screen needed the identical figures and a third inline copy
   of them is this project's signature defect — six incidents and counting.

   Keyed on the category string exactly as stored, so a category outside CATS
   is present in the result rather than silently dropped. Ordering is left to
   the caller: renderSummary() walks CATS, keeping its table's fixed category
   order and its existing behaviour of ignoring anything off that list.

   Accumulates in ONE pass over `live`, in `live`'s own order, so each bucket
   receives exactly the values — in exactly the order — that the three separate
   reduces it replaced received. Floating-point addition is not associative and
   "near enough" is not the same number; this was proved bit-identical across
   the real inventory and hostile inputs before it shipped. */
function categoryTotals(live) {
  const out = new Map();
  live.forEach((i) => {
    const key = i.category == null ? "" : i.category;
    if (!out.has(key)) out.set(key, { category: key, lines: 0, units: 0, cost: 0, sale: 0 });
    const t = out.get(key);
    t.lines++;
    t.units += n(i.qty);
    t.cost += n(i.qty) * n(i.cost);
    t.sale += n(i.qty) * n(i.sale);
  });
  return out;
}
const NO_CATEGORY_TOTAL = { category: "", lines: 0, units: 0, cost: 0, sale: 0 };

function renderSummary() {
  const live = ITEMS.filter((i) => !i.archived);
  const { units, cost, sale } = stockOnHand(live);
  const zero = live.filter((i) => n(i.qty) <= 0).length;
  const nocost = live.filter((i) => n(i.cost) <= 0 && n(i.qty) > 0).length;
  $("#statRow").innerHTML = `
    <div class="b"><div class="k">Lines on hand</div><div class="v">${inr(live.filter((i) => n(i.qty) > 0).length)}</div><div class="n">${inr(live.length)} total, ${inr(zero)} at nil</div></div>
    <div class="b"><div class="k">Units</div><div class="v">${inr(units)}</div><div class="n">across ${inr(CATS.filter((c) => live.some((i) => i.category === c)).length)} categories</div></div>
    <div class="b"><div class="k">Value at landing price</div><div class="v">₹${inr(cost)}</div><div class="n">the capital still locked in stock</div></div>
    <div class="b"><div class="k">Value at sale price</div><div class="v">₹${inr(sale)}</div><div class="n">ceiling, not an expectation</div></div>
    <div class="b"><div class="k">Missing landing price</div><div class="v">${inr(nocost)}</div><div class="n">lines that understate the landing price figure</div></div>`;

  /* Was three inline reduces here until Phase 7. The figures are unchanged —
     categoryTotals() accumulates in the same order over the same items — and
     any other screen that needs them reads the same function, so no two
     screens can report different stock for the same category. */
  const catTotals = categoryTotals(live);
  const rows = CATS.map((c) => {
    const t = catTotals.get(c) || NO_CATEGORY_TOTAL;
    return { c, len: t.lines, u: t.units, cv: t.cost, sv: t.sale };
  }).filter((r) => r.len);
  $("#catBody").innerHTML = rows.length
    ? rows
        .map(
          (r) => `<tr><td><span class="pill ${CATCLASS[r.c] || "other"}">${esc(r.c)}</span></td>
    <td class="num">${inr(r.len)}</td><td class="num">${inr(r.u)}</td><td class="num">${inr(r.cv)}</td>
    <td class="num">${inr(r.sv)}</td><td class="num">${r.cv ? ((r.sv / r.cv - 1) * 100).toFixed(1) + "%" : "—"}</td></tr>`
        )
        .join("")
    : `<tr><td colspan="6" class="muted">No stock entered yet.</td></tr>`;

  const bt = baselineTotals(live);
  let baseRows = "";
  bt.rows.forEach((r) => {
    const d = r.nowCost - r.baseCost;
    baseRows += `<tr><td>${esc(r.g)}</td><td class="num">${inr(r.baseUnits)}</td><td class="num">${inr(r.baseCost)}</td>
      <td class="num">${inr(r.nowUnits)}</td><td class="num">${inr(r.nowCost)}</td>
      <td class="num" style="color:${Math.abs(d) < 1 ? "var(--slate)" : d < 0 ? "var(--stamp)" : "var(--green)"}">${d >= 0 ? "+" : ""}${inr(d)}</td></tr>`;
  });
  baseRows += `<tr style="font-weight:700"><td>Total</td><td class="num">${inr(bt.baselineUnits)}</td><td class="num">${inr(bt.baselineCost)}</td>
      <td class="num">${inr(bt.nowUnits)}</td><td class="num">${inr(bt.nowCost)}</td><td class="num">${bt.nowCost - bt.baselineCost >= 0 ? "+" : ""}${inr(bt.nowCost - bt.baselineCost)}</td></tr>`;
  $("#baseBody").innerHTML = baseRows;

  renderTodayMargin();

  const m = todayISO().slice(0, 7);
  fetchJSON(`/api/documents?from=${m}-01&to=${m}-31`)
    .then(({ documents }) => {
      const mb = documents.filter((d) => d.status !== "cancelled");
      const mt = mb.reduce((a, b) => a + n(b.total), 0);
      $("#monthBox").innerHTML = mb.length
        ? `<div class="stat">
        <div class="b"><div class="k">Bills</div><div class="v">${inr(mb.length)}</div><div class="n">${inr(mb.filter((b) => b.kind === "TAX").length)} tax invoices</div></div>
        <div class="b"><div class="k">Value billed</div><div class="v">₹${inr(mt)}</div><div class="n">including tax where charged</div></div>
      </div>`
        : `<p class="muted">No bills this month yet.</p>`;
    })
    .catch(() => {
      $("#monthBox").innerHTML = `<p class="muted">Could not load this month's bills.</p>`;
    });

  fetchJSON("/api/reports/stock-ledger")
    .then(({ mismatches }) => {
      if (!mismatches.length) {
        $("#ledgerBox").innerHTML = `<p style="color:var(--green);font-weight:600">✓ Stock ledger: consistent</p>`;
        return;
      }
      $("#ledgerBox").innerHTML = `
        <p style="color:var(--stamp);font-weight:600">⚠ Stock ledger: ${mismatches.length} item${mismatches.length === 1 ? "" : "s"} mismatched — qty does not equal its recorded stock moves</p>
        <div class="scroll"><table><thead><tr><th>Particulars</th><th class="num">Qty</th><th class="num">Moves sum</th><th class="num">Difference</th></tr></thead>
          <tbody>${mismatches
            .map(
              (m) => `<tr><td>${esc(m.description)}${m.brand ? " — " + esc(m.brand) : ""}</td>
            <td class="num">${inr(m.qty)}</td><td class="num">${inr(m.moveSum)}</td>
            <td class="num" style="color:var(--stamp)">${m.diff >= 0 ? "+" : ""}${inr(m.diff)}</td></tr>`
            )
            .join("")}</tbody></table></div>`;
    })
    .catch(() => {
      $("#ledgerBox").innerHTML = `<p class="muted">Could not run the stock ledger check.</p>`;
    });
}

/* ============================ setup ============================ */
function renderSetup() {
  const c = SETTINGS;
  $("#cName").value = c.shop_name || "";
  $("#cTag").value = c.shop_tag || "";
  $("#cAddr").value = c.shop_address || "";
  $("#cRegAddr").value = c.shop_registered_address || "";
  $("#cPhone").value = c.shop_phone || "";
  $("#cMob").value = c.shop_mobile || "";
  $("#cMail").value = c.shop_email || "";
  $("#cGst").value = c.shop_gstin || "";
  $("#cPan").value = c.shop_pan || "";
  $("#cState").value = c.shop_state || "";
  $("#cStateCode").value = c.shop_state_code || "";
  $("#cMantra").value = c.mantra || "";
  $("#cShowMantra").checked = c.show_mantra === "1" || c.show_mantra === true;
  $("#cGstDef").value = c.gst_default || 18;
  $("#cBankName").value = c.bank_name || "";
  $("#cBankBranch").value = c.bank_branch || "";
  $("#cBankIfsc").value = c.bank_ifsc || "";
  $("#cBankAcct").value = c.bank_account_no || "";
  $("#hsnTyre").value = c["hsn_default:Tyre"] || "";
  $("#hsnTube").value = c["hsn_default:Tube / Flap"] || "";
  $("#hsnBatt").value = c["hsn_default:Battery"] || "";
  $("#hsnOil").value = c["hsn_default:Oil / Lubricant"] || "";
  $("#hsnOther").value = c["hsn_default:Other"] || "";
  $("#hsnSummaryDepth").value = c.hsn_summary_depth || "4";
  $("#cShrinkFloor").value = c.invoice_shrink_floor_pct || "50";
  const estCounter = COUNTERS.find((x) => x.name === "EST");
  $("#counterList").textContent = COUNTERS.length ? COUNTERS.map((x) => `${x.name}: next ${inr(x.next_value)}`).join(" · ") : "No documents issued yet.";
  const estLocked = !!(estCounter && estCounter.in_use);
  $("#btnSetEstStart").disabled = estLocked;
  $("#cEstStart").disabled = estLocked;
  if (estLocked) $("#cEstStart").placeholder = "already active — see above";
  else if (estCounter) $("#cEstStart").placeholder = String(estCounter.next_value) + " (seeded — still changeable before first use)";
  renderPrinterOptions();
  refreshPrinterStatus();
  $("#cBackupDir").value = c.backup_dir || "";
  $("#cSmtpEmail").value = c.smtp_sender_email || "";
  $("#cSmtpPass").value = c.smtp_app_password || "";
  $("#cRecip1").value = c.email_recipient_1 || "";
  $("#cRecip2").value = c.email_recipient_2 || "";
  $("#cRecip3").value = c.email_recipient_3 || "";
  $("#cAttachBackup").value = c.email_attach_backup || "daily";
  renderOpsHealth();
}

/* ============================ backups & email health (Phase 6) ============================ */
function fmtDT(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) + ", " + d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
}

// Shared by the Summary page's health card and the Setup page's two status
// boxes — one source of truth (OPS, loaded from GET /api/ops/status) so the
// two screens can never disagree about whether the last backup or email
// actually worked (build plan Phase 6 spec, section 6: "make failure
// visible", not just once but everywhere the owner might look).
function renderOpsHealth() {
  const b = OPS.backup || {},
    e = OPS.email || {},
    x = OPS.weeklyExport || {};

  const backupLine = b.lastSuccess
    ? `Last successful backup: ${fmtDT(b.lastSuccess.at)}`
    : "Last successful backup: none recorded yet";
  const backupWarn = b.stale ? `<div class="muted err">⚠ No successful backup in the last ${b.staleHours} hours — check the laptop is being turned on, and that the backup folder is reachable.</div>` : "";
  const backupFailLine = b.lastAttempt && b.lastAttempt.status === "error"
    ? `<div class="muted err">Last attempt failed: ${esc(b.lastAttempt.detail || "")} (${fmtDT(b.lastAttempt.at)})</div>`
    : "";

  const emailLine = e.lastSuccess ? `Last successful summary email: ${fmtDT(e.lastSuccess.at)}` : "Last successful summary email: none sent yet";
  const emailWarn = e.failed ? `<div class="muted err">⚠ The last email attempt failed: ${esc(e.lastAttempt.detail || "")} (${fmtDT(e.lastAttempt.at)})</div>` : "";
  // src/mailer.js skips the backup attachment (sends the summary text alone)
  // when it's too large to email, or couldn't be read/redacted — either way
  // it records that in the success row's own detail text rather than a
  // separate field, so this is a substring check, not a new OPS field.
  const attachSkipped = e.lastSuccess && /backup NOT attached/.test(e.lastSuccess.detail || "");
  const attachWarn = attachSkipped ? `<div class="muted err">⚠ Last email sent without the backup attached — ${esc((e.lastSuccess.detail.split("NOT attached — ")[1] || "").replace(/\)$/, ""))}.</div>` : "";

  const exportLine = x.lastSuccess ? `Last weekly export: ${fmtDT(x.lastSuccess.at)}` : "Last weekly export: none run yet";

  const summaryBox = $("#opsHealthBox");
  if (summaryBox) {
    summaryBox.innerHTML = `
      <p class="${b.stale ? "muted err" : "muted"}">${backupLine}</p>
      ${backupWarn}${backupFailLine}
      <p class="${e.failed ? "muted err" : "muted"}">${emailLine}</p>
      ${emailWarn}${attachWarn}
      <p class="muted">${exportLine}</p>`;
  }

  const backupBox = $("#backupStatusBox");
  if (backupBox) {
    backupBox.innerHTML = `<p class="${b.stale ? "muted err" : "muted"}">${backupLine}${b.dir ? " · folder: " + esc(b.dir) : ""}</p>${backupFailLine}<p class="muted">${exportLine}</p>`;
  }
  const emailBox = $("#emailStatusBox");
  if (emailBox) {
    emailBox.innerHTML = `<p class="${e.failed ? "muted err" : "muted"}">${emailLine}</p>${emailWarn}${attachWarn}`;
  }
  const dirHint = $("#backupDirEffective");
  if (dirHint) dirHint.textContent = b.dir ? `Currently writing to: ${b.dir}` : "";
}

/* ============================ printing (Phase 5) ============================ */
// Populated from platform.listPrinters() (GET /api/printers) — never a
// typed queue name. The saved choice (SETTINGS.printer_name, blank means
// "system default") is preserved as the selection even if it isn't in the
// freshly-fetched list (e.g. the list hasn't loaded yet, or the printer was
// temporarily unreachable) — Refresh list re-syncs it.
function renderPrinterOptions() {
  const sel = $("#cPrinter");
  if (!sel) return;
  const current = SETTINGS.printer_name || "";
  sel.innerHTML =
    `<option value="">System default</option>` +
    PRINTERS.map((p) => `<option value="${esc(p.name)}">${esc(p.name)}${p.isDefault ? " (system default)" : ""}</option>`).join("");
  if (current && !PRINTERS.some((p) => p.name === current)) {
    sel.innerHTML += `<option value="${esc(current)}">${esc(current)} (not seen in the current list)</option>`;
  }
  sel.value = current;
}
// Polls the printer currently selected in the dropdown (not necessarily the
// saved one yet, if the operator is mid-pick) — "Printer offline" is worth
// seeing before a click, not after (build plan section 7).
async function refreshPrinterStatus() {
  const box = $("#printerStatus");
  if (!box) return;
  const printer = $("#cPrinter") ? $("#cPrinter").value : SETTINGS.printer_name || "";
  try {
    const s = await fetchJSON(`/api/printers/status${printer ? "?printer=" + encodeURIComponent(printer) : ""}`);
    box.textContent = (printer || "System default printer") + " — " + (s.online ? "online" : "offline") + (s.message ? ` (${s.message})` : "");
    box.classList.toggle("err", !s.online);
  } catch (err) {
    box.textContent = "Could not check printer status";
    box.classList.add("err");
  }
}

/* ============================ CSV import ============================ */
const FIELDS = [
  { k: "desc", label: "Particulars / description", hints: ["particular", "description", "item", "size", "product", "name", "desc"], need: true },
  { k: "brand", label: "Brand", hints: ["brand", "make", "company"] },
  { k: "cat", label: "Category", hints: ["category", "type", "cat"] },
  { k: "hsn", label: "HSN", hints: ["hsn", "sac"] },
  { k: "qty", label: "Quantity", hints: ["qty", "quantity", "stock", "nos", "pcs"], need: true },
  { k: "cost", label: "Landing price per unit", hints: ["cost", "cp", "purchase", "landed", "landing", "basic"] },
  { k: "rate", label: "Sale price per unit", hints: ["sale", "sp", "selling", "rate", "mrp", "retail"] },
  { k: "gst", label: "GST %", hints: ["gst", "tax", "rate%"] },
  { k: "since", label: "Year bought", hints: ["year", "since", "date", "purchase date"] },
];
function guess(headers, hints) {
  for (const h of hints) {
    const i = headers.findIndex((x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, "").includes(h.replace(/[^a-z0-9]/g, "")));
    if (i >= 0) return i;
  }
  return -1;
}
function impRead(text) {
  const rows = parseCSV(text);
  if (rows.length < 2) {
    toast("Need a header row and at least one data row", true);
    return;
  }
  let hi = 0;
  for (let i = 0; i < Math.min(rows.length, 8); i++) {
    const filled = rows[i].filter((c) => String(c).trim() !== "").length;
    if (filled >= Math.max(2, Math.floor(rows[i].length * 0.4))) {
      hi = i;
      break;
    }
  }
  const headers = rows[hi].map((h, i) => String(h).trim() || "Column " + (i + 1));
  imp = { headers, rows: rows.slice(hi + 1), map: {}, defCat: "Tyre" };
  FIELDS.forEach((f) => {
    imp.map[f.k] = guess(headers, f.hints);
  });
  $("#impMap").style.display = "block";
  $("#impMap").innerHTML = `<h3 style="font-size:12px;letter-spacing:.13em;text-transform:uppercase;color:var(--ink-soft)">Match the columns</h3>
    <div class="row">${FIELDS.map(
      (f) => `<div class="f" style="flex:1 1 170px"><label>${f.label}${f.need ? " *" : ""}</label>
      <select data-map="${f.k}"><option value="-1">— not in file —</option>
      ${imp.headers.map((h, i) => `<option value="${i}"${imp.map[f.k] === i ? " selected" : ""}>${esc(h)}</option>`).join("")}</select></div>`
    ).join("")}
    <div class="f" style="flex:1 1 170px"><label>Category if column missing</label>
      <select data-defcat>${CATS.map((c) => `<option>${c}</option>`).join("")}</select></div></div>`;
  impPreview();
  $("#impGo").style.display = "inline-block";
}
function impRow(r) {
  const g = (k) => {
    const i = imp.map[k];
    return i >= 0 ? String(r[i] == null ? "" : r[i]).trim() : "";
  };
  const num = (v) => {
    const x = parseFloat(String(v).replace(/[^0-9.\-]/g, ""));
    return isFinite(x) ? x : 0;
  };
  let cat = g("cat");
  const match = CATS.find((c) => c.toLowerCase().replace(/[^a-z]/g, "") === cat.toLowerCase().replace(/[^a-z]/g, ""));
  if (match) cat = match;
  else cat = sniffCat(cat + " " + g("desc") + " " + g("brand")) || imp.defCat;
  let since = g("since");
  const ym = String(since).match(/(19|20)\d{2}/);
  since = ym ? ym[0] : "";
  return { desc: g("desc"), brand: g("brand"), cat, hsn: g("hsn"), qty: num(g("qty")), cost: num(g("cost")), rate: num(g("rate")), gst: imp.map.gst >= 0 ? num(g("gst")) : Number(SETTINGS.gst_default) || 18, since };
}
function impPreview() {
  const rows = imp.rows.filter((r) => {
    const i = imp.map.desc;
    return i >= 0 && String(r[i] || "").trim() !== "";
  });
  const prev = rows.slice(0, 5).map(impRow);
  $("#impPrev").innerHTML = `<p class="muted"><b>${rows.length}</b> rows ready. First five as they will import:</p>
    <div class="scroll"><table><thead><tr><th>Particulars</th><th>Brand</th><th>Category</th><th class="num">Qty</th>
      <th class="num">Landing</th><th class="num">Sale price</th></tr></thead><tbody>
      ${prev
        .map(
          (p) => `<tr><td>${esc(p.desc)}</td><td>${esc(p.brand)}</td><td>${esc(p.cat)}</td>
        <td class="num">${inr(p.qty)}</td><td class="num">${inr(p.cost)}</td><td class="num">${inr(p.rate)}</td></tr>`
        )
        .join("")}
    </tbody></table></div>`;
  imp.ready = rows;
}

/* ============================ events ============================ */
function go(name) {
  $$(".page").forEach((p) => p.classList.remove("on"));
  $("#page-" + name).classList.add("on");
  $$(".tab").forEach((t) => t.setAttribute("aria-selected", t.dataset.go === name ? "true" : "false"));
  if (name === "summary") renderSummary();
  if (name === "setup") renderSetup();
  if (name === "bills") renderBills();
  if (name === "outstanding") loadOutstanding().then(renderOutstanding);
  if (name === "owed") loadOwed().then(renderOwed);
  if (name === "pricehist") {
    loadPriceMovement().then(renderPriceMovement);
    renderRealisedMargin();
  }
  window.scrollTo(0, 0);
}
$$(".tab").forEach((t) => (t.onclick = () => go(t.dataset.go)));

/* bill fields */
$("#bType").onchange = (e) => {
  draft.type = e.target.value;
  $("#igstWrap").style.display = isTaxed(draft.type) ? "" : "none";
  renderLines();
};
$("#bDate").onchange = (e) => {
  draft.date = e.target.value;
  renderPreview();
};
$("#bIgst").onchange = (e) => {
  draft.igst = e.target.checked;
  renderPreview();
};
$("#bIncl").onchange = (e) => {
  draft.incl = e.target.checked;
  renderPreview();
};
$("#pName").oninput = (e) => {
  draft.party.name = e.target.value;
  renderPreview();
};
$("#pPhone").oninput = (e) => {
  draft.party.phone = e.target.value;
  renderPreview();
};
$("#pAddr").oninput = (e) => {
  draft.party.addr = e.target.value;
  renderPreview();
};
$("#pGstin").oninput = (e) => {
  draft.party.gstin = e.target.value;
  renderPreview();
};
$("#pState").oninput = (e) => {
  draft.party.state = e.target.value;
  renderPreview();
};
$("#pStateCode").oninput = (e) => {
  draft.party.state_code = e.target.value;
  renderPreview();
};
$("#bTransport").oninput = (e) => {
  draft.transport_mode = e.target.value;
  renderPreview();
};
$("#bPayMode").oninput = (e) => {
  draft.payment_mode = e.target.value;
  renderPreview();
};
$("#bPlaceSupply").oninput = (e) => {
  draft.place_of_supply = e.target.value;
  renderPreview();
};
$("#cnSame").onchange = (e) => {
  draft.consignee.same = e.target.checked;
  $("#cnFields").style.display = e.target.checked ? "none" : "";
  renderPreview();
};
$("#cnName").oninput = (e) => {
  draft.consignee.name = e.target.value;
  renderPreview();
};
$("#cnAddr").oninput = (e) => {
  draft.consignee.addr = e.target.value;
  renderPreview();
};
$("#cnGstin").oninput = (e) => {
  draft.consignee.gstin = e.target.value;
  renderPreview();
};
$("#cnState").oninput = (e) => {
  draft.consignee.state = e.target.value;
  renderPreview();
};
$("#cnStateCode").oninput = (e) => {
  draft.consignee.state_code = e.target.value;
  renderPreview();
};
$("#bDisc").oninput = (e) => {
  draft.disc = e.target.value;
  renderPreview();
};
$("#bDiscType").onchange = (e) => {
  draft.disc_type = e.target.value;
  renderPreview();
};
$("#bRound").onchange = (e) => {
  draft.round = e.target.value;
  renderPreview();
};
$("#bNote").oninput = (e) => {
  draft.note = e.target.value;
  renderPreview();
};
// The preview's true-width content only needs to be re-scaled (not
// reflowed) when the panel width changes, e.g. the browser window resizing
// or the sidebar's own responsive breakpoint firing — rAF-throttled since
// resize fires continuously during a drag.
let previewResizeRAF = null;
window.addEventListener("resize", () => {
  if (previewResizeRAF) return;
  previewResizeRAF = requestAnimationFrame(() => {
    previewResizeRAF = null;
    fitPreview();
  });
});

$("#pick").addEventListener("input", (e) => {
  pickList = searchItems(e.target.value);
  pickIdx = pickList.length ? 0 : -1;
  renderPick();
});
$("#pick").addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    pickIdx = Math.min(pickIdx + 1, pickList.length - 1);
    renderPick();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    pickIdx = Math.max(pickIdx - 1, 0);
    renderPick();
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (pickIdx >= 0 && pickList[pickIdx]) addLine(pickList[pickIdx]);
    else addLine(null);
    e.target.value = "";
    closePick();
  } else if (e.key === "Escape") closePick();
});
$("#pickRes").addEventListener("click", (e) => {
  const d = e.target.closest("[data-pi]");
  if (!d) return;
  addLine(pickList[+d.dataset.pi]);
  $("#pick").value = "";
  closePick();
  $("#pick").focus();
});
document.addEventListener("click", (e) => {
  if (!e.target.closest(".picker")) closePick();
});

$("#lineBody").addEventListener("input", (e) => {
  const t = e.target;
  if (t.dataset.li == null) return;
  const l = draft.lines[+t.dataset.li];
  if (!l) return;
  l[t.dataset.k] = t.value;
  const row = t.closest("tr");
  const cell = row.querySelector("td.num");
  if (cell) cell.textContent = inr(n(l.qty) * n(l.rate), true);
  if (t.dataset.k === "gst_rate") {
    // Surgical update, not a full renderLines() — that would blow away the
    // cursor position mid-keystroke.
    const mismatchItem = lineGstMismatch(l);
    t.style.borderColor = mismatchItem ? "var(--stamp)" : "";
    t.style.background = mismatchItem ? "#fdf0f0" : "";
    let marker = row.querySelector(".gst-warn");
    if (mismatchItem) {
      if (!marker) {
        t.insertAdjacentHTML("afterend", gstWarnMarkup(mismatchItem));
      } else {
        marker.title = `Stock item is set to ${n(mismatchItem.gst_rate)}% GST — this line is billed at a different rate`;
      }
    } else if (marker) {
      marker.remove();
    }
  }
  renderPreview();
});
$("#lineBody").addEventListener("click", (e) => {
  const b = e.target.closest("[data-del]");
  if (!b) return;
  draft.lines.splice(+b.dataset.del, 1);
  renderLines();
});
$("#btnSave").onclick = () => saveBill({ print: true });
$("#btnSaveNoPrint").onclick = () => saveBill({ print: false });
$("#btnPrint").onclick = () => doPrintBill(draft);
$("#btnPrintLast").onclick = async () => {
  // Guard against a second job on the same document. saveBill() fires its
  // print without disabling this button, so "Save & print" leaves the card
  // reading "printing…" for ~31s with this button live — one impatient click
  // there is the exact incident this phase exists to prevent, reached through
  // the sibling path. Guarding on the in-flight state rather than on
  // `disabled` cannot get stuck: the state always resolves to
  // printed/failed/none.
  if (!lastSaved || lastSaved.printState === "printing") return;
  const id = lastSaved.id;
  const no = lastSaved.no;
  lastSaved.printState = "printing";
  renderLastBillCard();
  const btn = $("#btnPrintLast");
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Printing…";
  try {
    const ok = await silentPrint(id, `Bill ${no}`);
    if (lastSaved && lastSaved.id === id) {
      lastSaved.printState = ok ? "printed" : "failed";
      renderLastBillCard();
    }
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
};
$("#btnPrintLastBrowser").onclick = () => lastSaved && doPrintBill(lastSaved);
$("#btnCancelLast").onclick = cancelLastBill;
$("#btnClear").onclick = () => {
  const t = draft.type;
  hideBillError();
  newDraft();
  draft.type = t;
  bindDraft();
  resetBillPayment();
  renderLines();
};
$("#bPayCash").onclick = () => {
  billPaymentChoice = billPaymentChoice === "cash" ? null : "cash";
  renderBillPayment();
};
$("#bPayUpi").onclick = () => {
  billPaymentChoice = billPaymentChoice === "upi" ? null : "upi";
  renderBillPayment();
};
$("#bPayNotPaid").onclick = () => {
  billPaymentChoice = billPaymentChoice === "notpaid" ? null : "notpaid";
  renderBillPayment();
};
$("#bPayMixedToggle").onclick = () => {
  billPaymentChoice = billPaymentChoice === "mixed" ? null : "mixed";
  renderBillPayment();
};
$("#bPayOtherToggle").onclick = () => {
  billPaymentChoice = billPaymentChoice === "other" ? null : "other";
  renderBillPayment();
};
$("#bPayAmount").addEventListener("input", renderBillPayment);
$("#bPayModeSel").addEventListener("change", renderBillPayment);
// "input", not "change": the running balance and the over-payment warning
// have to move while he is still typing, not when the box loses focus.
$("#bPayMixedCash").addEventListener("input", renderBillPayment);
$("#bPayMixedUpi").addEventListener("input", renderBillPayment);

/* stock */
["sSearch", "sCat", "sBrand", "sShow"].forEach((id) => {
  $("#" + id).addEventListener("input", renderStock);
  $("#" + id).addEventListener("change", renderStock);
});
$("#stockBody").addEventListener("change", async (e) => {
  const t = e.target;
  if (draftItem && (t.id === "draftDesc" || t.id === "draftBrand" || t.id === "draftCat")) {
    draftItem.desc = $("#draftDesc").value;
    draftItem.brand = $("#draftBrand").value;
    draftItem.cat = $("#draftCat").value;
    const desc = draftItem.desc.trim();
    if (!desc || desc === "New item") return; // not persisted until a real description is entered
    try {
      const { item } = await fetchJSON("/api/items", {
        method: "POST",
        body: JSON.stringify({ description: desc, brand: draftItem.brand.trim() || null, category: draftItem.cat, gst_rate: Number(SETTINGS.gst_default) || 18 }),
      });
      draftItem = null;
      ITEMS.unshift(item);
      renderStock();
      toast("Item added");
    } catch (err) {
      toast(err.message || "Could not add item", true);
    }
    return;
  }
  if (!t.dataset.id) return;
  const id = t.dataset.id;
  try {
    if (t.dataset.field) {
      const value = t.dataset.field === "gst_rate" ? n(t.value) : t.value;
      const { item } = await fetchJSON(`/api/items/${id}`, { method: "PATCH", body: JSON.stringify({ [t.dataset.field]: value }) });
      replaceItem(item);
    } else if (t.dataset.price) {
      if (t.value === "") return;
      const { result } = await fetchJSON(`/api/items/${id}/price`, {
        method: "POST",
        body: JSON.stringify({ kind: t.dataset.price, value: n(t.value), reason: null }),
      });
      const it = ITEMS.find((x) => x.id === id);
      if (it) it[result.kind] = result.newValue;
    }
    renderStock();
  } catch (err) {
    toast(err.message || "Could not save that change", true);
    renderStock();
  }
});
$("#stockBody").addEventListener("click", async (e) => {
  if (e.target.id === "draftCancel") {
    draftItem = null;
    renderStock();
    return;
  }
  const adj = e.target.closest("[data-adjust]");
  if (adj) return openAdj(adj.dataset.adjust);
  const hist = e.target.closest("[data-hist]");
  if (hist) return openPriceHistory(hist.dataset.hist);
  const arch = e.target.closest("[data-archive]");
  if (arch) {
    const it = ITEMS.find((x) => x.id === arch.dataset.archive);
    if (!confirm(`Archive "${it ? it.description : "this item"}"? It leaves the stock list and picker but its history is kept.`)) return;
    try {
      const { item } = await fetchJSON(`/api/items/${arch.dataset.archive}`, { method: "PATCH", body: JSON.stringify({ archived: true }) });
      replaceItem(item);
      renderStock();
      renderSummary();
      toast("Item archived");
    } catch (err) {
      toast(err.message || "Could not archive item", true);
    }
    return;
  }
  const unarch = e.target.closest("[data-unarchive]");
  if (unarch) {
    try {
      const { item } = await fetchJSON(`/api/items/${unarch.dataset.unarchive}`, { method: "PATCH", body: JSON.stringify({ archived: false }) });
      replaceItem(item);
      renderStock();
      renderSummary();
      toast("Item restored");
    } catch (err) {
      toast(err.message || "Could not restore item", true);
    }
  }
});
$("#stockBody").addEventListener("change", (e) => {
  const c = e.target.closest("[data-schk]");
  if (!c) return;
  if (c.checked) stockSel.add(c.dataset.schk);
  else stockSel.delete(c.dataset.schk);
  $("#sSelCount").textContent = stockSel.size;
  $("#sHeadChk").checked = stockFiltered().length > 0 && stockFiltered().every((it) => stockSel.has(it.id));
});
$("#sHeadChk").onchange = (e) => {
  if (e.target.checked) stockFiltered().forEach((i) => stockSel.add(i.id));
  else stockSel.clear();
  renderStock();
};
$("#sSelAll").onclick = () => {
  stockFiltered().forEach((i) => stockSel.add(i.id));
  renderStock();
};
$("#sSelNone").onclick = () => {
  stockSel.clear();
  renderStock();
};
$("#sBulkAssign").onclick = async () => {
  if (!stockSel.size) return toast("Check some items in the table above first", true);
  const hsn = $("#sBulkHsn").value.trim();
  const e = hsnError(hsn);
  if (e) return toast(e, true);
  const itemIds = Array.from(stockSel);
  const label = hsn ? `HSN ${hsn}` : "a blank HSN";
  if (!confirm(`Set ${label} on ${itemIds.length} selected item(s)?`)) return;
  try {
    const { applied, skipped } = await fetchJSON("/api/items/bulk-hsn", {
      method: "POST",
      body: JSON.stringify({ item_ids: itemIds, hsn: hsn || null }),
    });
    await loadItems();
    stockSel.clear();
    $("#sBulkHsn").value = "";
    renderStock();
    toast(`${applied.length} item(s) updated${skipped.length ? `, ${skipped.length} skipped` : ""}`);
  } catch (err) {
    toast(err.message || "Bulk HSN assignment failed", true);
  }
};
$("#btnAddItem").onclick = () => {
  if (draftItem) {
    const f = $("#draftDesc");
    if (f) f.focus();
    return;
  }
  draftItem = { desc: "", brand: "", cat: "Other" };
  renderStock();
  const f = $("#draftDesc");
  if (f) f.focus();
};
$("#btnExportStock").onclick = () => {
  const rows = [["Particulars", "Brand", "Category", "HSN", "Qty", "Landing price", "Sale price", "GST%", "Since", "Landing value"]];
  stockFiltered().forEach((i) => rows.push([i.description, i.brand, i.category, i.hsn, i.qty, i.cost, i.sale, i.gst_rate, i.purchase_year, n(i.qty) * n(i.cost)]));
  download("desk-stock-" + todayISO() + ".csv", toCSV(rows));
  toast("Stock CSV downloaded");
};

/* stock adjustment modal */
function openAdj(id) {
  adjItemId = id;
  const it = ITEMS.find((x) => x.id === id);
  $("#adjItemName").textContent = it ? `${it.description}${it.brand ? " — " + it.brand : ""} · currently ${inr(it.qty)} in stock` : "";
  $("#adjKind").value = "";
  $("#adjKind").classList.remove("attn");
  $("#adjDelta").value = "";
  $("#adjNote").value = "";
  $("#adjNeedReason").style.display = "none";
  $("#adjSaleWarning").style.display = "none";
  $("#adjModal").classList.add("on");
}
$("#adjClose").onclick = () => $("#adjModal").classList.remove("on");
$("#adjModal").addEventListener("click", (e) => {
  if (e.target.id === "adjModal") $("#adjModal").classList.remove("on");
});
// Live, not just on Apply — this is advisory only (1c: legitimate reductions
// must stay possible in two clicks), so it never blocks, unlike the reason
// check below. Shown only for a reduction; an increase is a purchase or a
// count correction and needs no warning.
$("#adjDelta").addEventListener("input", () => {
  $("#adjSaleWarning").style.display = n($("#adjDelta").value) < 0 ? "block" : "none";
});
$("#adjKind").addEventListener("change", () => {
  if ($("#adjKind").value) {
    $("#adjNeedReason").style.display = "none";
    $("#adjKind").classList.remove("attn");
  }
});
$("#adjGo").onclick = async () => {
  const delta = n($("#adjDelta").value);
  if (!delta) return toast("Enter a non-zero change", true);
  if (!$("#adjKind").value) {
    $("#adjNeedReason").style.display = "block";
    $("#adjKind").classList.add("attn");
    return;
  }
  try {
    await fetchJSON(`/api/items/${adjItemId}/stock`, {
      method: "POST",
      body: JSON.stringify({ delta, kind: $("#adjKind").value, note: $("#adjNote").value || null }),
    });
    const { item } = await fetchJSON(`/api/items/${adjItemId}`);
    replaceItem(item);
    $("#adjModal").classList.remove("on");
    renderStock();
    renderSummary();
    toast("Stock adjusted");
  } catch (err) {
    toast(err.message || "Could not adjust stock", true);
  }
};

/* record payment modal — the "balance collected later" path (plan section
   11): records a payment against an already-saved document without editing
   it, from either the Saved bills or Outstanding balances screen. */
function openPay(id, row) {
  payDocId = id;
  const balance = row ? n(row.total) - n(row.received || 0) : null;
  $("#payDocInfo").textContent = row
    ? `${kindLabel(row.kind)} ${row.number} · ${row.party_name || "—"} · balance ₹${inr(balance, true)}`
    : "";
  $("#payMode").value = "cash";
  $("#payAmount").value = balance != null && balance > 0 ? balance : "";
  $("#payReference").value = "";
  $("#payDate").value = todayISO();
  $("#payModal").classList.add("on");
}
$("#payClose").onclick = () => $("#payModal").classList.remove("on");
$("#payModal").addEventListener("click", (e) => {
  if (e.target.id === "payModal") $("#payModal").classList.remove("on");
});
$("#payGo").onclick = async () => {
  const amount = n($("#payAmount").value);
  if (!amount || amount <= 0) return toast("Enter a positive amount", true);
  try {
    await fetchJSON(`/api/documents/${payDocId}/payments`, {
      method: "POST",
      body: JSON.stringify({
        amount,
        mode: $("#payMode").value,
        reference: $("#payReference").value || null,
        received_at: $("#payDate").value || null,
      }),
    });
    $("#payModal").classList.remove("on");
    toast("Payment recorded");
    renderBills();
    if ($("#page-outstanding").classList.contains("on")) loadOutstanding().then(renderOutstanding);
  } catch (err) {
    toast(err.message || "Could not record the payment", true);
  }
};

/* ============================ outstanding balances ============================ */
async function loadOutstanding() {
  const { balances } = await fetchJSON("/api/reports/outstanding-balances");
  OUTSTANDING = balances;
}
function outSortList(list) {
  const { field, dir } = outSort;
  const mul = dir === "asc" ? 1 : -1;
  return [...list].sort((a, b) => {
    const av = a[field],
      bv = b[field];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    if (typeof av === "string") return mul * av.localeCompare(bv);
    return mul * (av - bv);
  });
}
function renderOutstanding() {
  const list = outSortList(OUTSTANDING);
  $("#outBody").innerHTML = list
    .map(
      (r) => `<tr>
    <td>${esc(r.party_name || "—")}</td>
    <td>${r.kind === "TAX" ? '<span class="pill tyre">Tax</span>' : r.kind === "PROFORMA" ? '<span class="pill batt">Proforma</span>' : '<span class="pill other">Est</span>'} <b>${esc(r.number)}</b></td>
    <td>${esc(dmy(r.doc_date))}</td>
    <td class="num">${inr(r.total, true)}</td>
    <td class="num">${inr(r.received, true)}</td>
    <td class="num" style="color:var(--stamp);font-weight:700">${inr(r.balance, true)}</td>
    <td class="num">${inr(r.days_outstanding)}</td>
    <td><button class="btn ghost sm" data-pay="${r.id}">Record payment</button></td>
  </tr>`
    )
    .join("");
  $("#outEmpty").style.display = list.length ? "none" : "block";
  $$("#outTbl th.sortable").forEach((th) => {
    th.classList.toggle("sort-asc", th.dataset.sort === outSort.field && outSort.dir === "asc");
    th.classList.toggle("sort-desc", th.dataset.sort === outSort.field && outSort.dir === "desc");
  });
}
$("#outTbl thead").addEventListener("click", (e) => {
  const th = e.target.closest("th.sortable");
  if (!th) return;
  const field = th.dataset.sort;
  if (outSort.field === field) {
    outSort.dir = outSort.dir === "asc" ? "desc" : "asc";
  } else {
    outSort.field = field;
    outSort.dir = field === "party_name" || field === "number" ? "asc" : "desc";
  }
  renderOutstanding();
});
$("#outBody").addEventListener("click", (e) => {
  const p = e.target.closest("[data-pay]");
  if (!p) return;
  const row = OUTSTANDING.find((x) => x.id === p.dataset.pay);
  if (row) openPay(row.id, row);
});

/* ==================== Phase 7b — money we owe ====================

   It is the mirror of the Outstanding
   balances tab: that one answers "who owes us, how much was the bill, how much
   has come in, how much is still due" from real documents; this answers the
   same four questions for money going the other way, from entries the operator
   types himself. It keeps that tab's words on purpose — Total, Balance, and
   Paid where that tab says Received — because it is the same idea and a second
   vocabulary for it would be a second thing to learn.

   IT COMPUTES NOTHING. Every figure — each row's paid and balance, and the
   Total row — comes from GET /api/owed, which is src/owed.js. The balance is
   never stored anywhere: it is the amount minus that entry's live payments,
   derived on every read, the same posture balanceForDocument() takes on the
   customer side.

   SETTLED NAMES STAY ON THE LIST. The Outstanding tab drops a document the
   moment its balance reaches zero, because a settled bill is finished business.
   Here, seeing what has already been paid off is most of the point, so a
   settled row reads "Settled" in place of a zero and stays where it is. */

// Shown against a payment; the values match the <option>s in #owedPayMode.
const OWED_MODES = { cash: "Cash", upi: "UPI", bank: "Bank", card: "Card", finance: "Finance", other: "Other" };
function owedModeLabel(mode) {
  return OWED_MODES[mode] || String(mode || "").replace(/^./, (c) => c.toUpperCase());
}

/* The same epsilon src/owed.js guards with, and the same one
   shared.paymentSummary() uses for "Paid in full". One value across the writer
   and the screen, so they can never disagree about whether a name is settled. */
const OWED_EPSILON = 0.004;

/* Deliberately cannot reject: it swallows its own failure instead. OWED is left
   empty, owedLoadFailed is set, and the card says so rather than drawing
   figures nobody can stand behind. */
async function loadOwed() {
  try {
    const r = await fetchJSON("/api/owed" + (owedShowArchived ? "?include_archived=1" : ""));
    OWED = r.owed || [];
    OWED_TOTALS = r.totals || { entries: 0, settled: 0, amount: 0, paid: 0, balance: 0, pct: null };
    owedLoadFailed = false;
  } catch (err) {
    OWED = [];
    OWED_TOTALS = { entries: 0, settled: 0, amount: 0, paid: 0, balance: 0, pct: null };
    owedLoadFailed = true;
  }
}

function renderOwed() {

  if (owedLoadFailed) {
    $("#owedBody").innerHTML = `<tr><td colspan="6" class="muted">Could not load what we owe. Nothing else on this page is affected.</td></tr>`;
    $("#owedEmpty").style.display = "none";
    $("#owedWarn").innerHTML = "";
    return;
  }

  /* THE TOTAL ROW TOTALS THE ROWS ON SCREEN, not the live list.

     Those are the same set until "Show removed entries" is ticked, and then
     they are not. OWED_TOTALS comes from src/owed.js over live rows only,
     deliberately, so it measures the real list rather than whatever the view
     happens to be showing. Drawing that same
     figure underneath a table that includes removed rows put a Total of 0.00
     directly beneath a row owing 5,000 -- shipped 25 Aug 2026 and caught on the
     first real use of the screen. A total that does not total the rows above it
     is how a report stops being trusted.

     This sums amount, paid and balance off the rows themselves. That is not a
     second implementation of anything: all three numbers were computed by
     src/owed.js and are only being added up per column here. The rule that
     derives a balance still lives in exactly one place. */
  const shown = OWED.reduce(
    (a, r) => ({ amount: a.amount + n(r.amount), paid: a.paid + n(r.paid), balance: a.balance + n(r.balance) }),
    { amount: 0, paid: 0, balance: 0 }
  );
  const removedShown = OWED.filter((r) => r.archived).length;

  /* When no removed row is on screen, the two figures describe the same set and
     must agree. Saying so when they part company is the posture src/margin.js
     takes with `reconciled`: check the invariant on every render, not only in
     a test. */
  const drift =
    !removedShown && OWED.length && Math.abs(shown.balance - n(OWED_TOTALS.balance)) > OWED_EPSILON;
  $("#owedWarn").innerHTML = drift
    ? `<p class="muted err" style="margin-bottom:10px">The rows below add up to ₹${inr(shown.balance, true)} still to pay, but the running total says ₹${inr(OWED_TOTALS.balance, true)}. The two should agree; until they do, treat this card as unreliable.</p>`
    : "";

  $("#owedBody").innerHTML = OWED.length
    ? OWED.map((r) => {
        const settled = r.balance <= OWED_EPSILON;
        return `<tr${r.archived ? ' class="taskrow-archived"' : ""}>
    <td><input data-owed-who="${r.id}" value="${esc(r.who)}" maxlength="200">${
      r.archived ? '<div class="prog-label">removed from the list</div>' : ""
    }</td>
    <td class="num"><input data-owed-amount="${r.id}" type="number" step="0.01" value="${r.amount}" style="text-align:right"></td>
    <td class="num">${inr(r.paid, true)}</td>
    <td class="num">${settled ? '<span class="muted">Settled</span>' : `<b style="color:var(--stamp)">${inr(r.balance, true)}</b>`}</td>
    <td><input data-owed-note="${r.id}" value="${esc(r.note || "")}" placeholder="Add a note" maxlength="500"></td>
    <td><button class="btn ghost sm" data-owed-open="${r.id}">Payments</button></td>
  </tr>`;
      }).join("") +
      `<tr style="font-weight:700"><td>${removedShown ? "Total, including removed" : "Total"}</td>
    <td class="num">${inr(shown.amount, true)}</td>
    <td class="num">${inr(shown.paid, true)}</td>
    <td class="num">${shown.balance <= OWED_EPSILON ? "Settled" : inr(shown.balance, true)}</td>
    <td colspan="2"></td>
  </tr>`
    : "";
  $("#owedEmpty").style.display = OWED.length ? "none" : "block";
}

/* One save path for the name, the amount and the note alike — saveTaskField()'s
   shape, for the same reasons. The control is disabled for the round trip,
   because this operator clicks again at anything that looks idle, and on failure
   it is put back to the value still held in OWED so the screen never shows a
   change the database refused.

   A REFUSAL HERE IS ORDINARY, NOT EXCEPTIONAL. src/owed.js blocks an amount
   edited below what has already been paid, and that message is written for him
   to read and act on. The revert is what makes it honest: without it the box
   would go on showing the number he typed while the database held another. */
async function saveOwedField(el, id, field, value) {
  const row = OWED.find((r) => String(r.id) === String(id));
  if (!row) return;
  el.disabled = true;
  try {
    const { entry, totals } = await fetchJSON("/api/owed/" + id, {
      method: "PATCH",
      body: JSON.stringify({ [field]: value }),
    });
    Object.assign(row, entry);
    OWED_TOTALS = totals;
    toast("Saved");
    /* Only an amount change moves a figure — this row's balance, the Total row
       and the bar above — so only an amount change redraws. A name or a note
       leaves the DOM alone, because the DOM already shows what he just typed
       and renderOwed() would take the caret with it. */
    if (field === "amount") {
      renderOwed();
    }
  } catch (err) {
    el.value = row[field] == null ? "" : row[field];
    toast(err.message || "Could not save that. Try again.", true);
  } finally {
    el.disabled = false;
  }
}

/* Comparing against OWED as well as relying on the change event means clicking
   in and out of an untouched box, or retyping the same words, writes nothing and
   does not move updated_at. */
$("#owedBody").addEventListener("change", (e) => {
  const who = e.target.closest("[data-owed-who]");
  if (who) {
    const row = OWED.find((r) => String(r.id) === String(who.dataset.owedWho));
    if (row && who.value.trim() === String(row.who || "").trim()) return;
    saveOwedField(who, who.dataset.owedWho, "who", who.value);
    return;
  }
  const amount = e.target.closest("[data-owed-amount]");
  if (amount) {
    const row = OWED.find((r) => String(r.id) === String(amount.dataset.owedAmount));
    if (row && n(amount.value) === n(row.amount)) return;
    saveOwedField(amount, amount.dataset.owedAmount, "amount", n(amount.value));
    return;
  }
  const note = e.target.closest("[data-owed-note]");
  if (!note) return;
  const row = OWED.find((r) => String(r.id) === String(note.dataset.owedNote));
  if (row && note.value.trim() === String(row.note || "").trim()) return;
  saveOwedField(note, note.dataset.owedNote, "note", note.value);
});

/* Enter blurs rather than saving directly, so the change handler above stays the
   one save path and the two cannot drift apart. */
$("#owedBody").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const box =
    e.target.closest("[data-owed-who]") ||
    e.target.closest("[data-owed-amount]") ||
    e.target.closest("[data-owed-note]");
  if (box) box.blur();
});

$("#owedBody").addEventListener("click", (e) => {
  const open = e.target.closest("[data-owed-open]");
  if (open) openOwed(open.dataset.owedOpen);
});

/* One modal per name: the three figures, a form for a payment made, every
   payment already made with an Undo beside each, and Remove.

   REMOVE LIVES HERE AND NOT ON THE ROW. Taking
   a name off this list may be taking a record of tens of thousands of rupees off
   it, and the button that does that belongs where he can already see what is
   behind it. Nothing is deleted either way — archived is a flag, exactly as on
   items and tasks — so a mis-click costs one tick of "Show removed entries". */
async function openOwed(id) {
  owedOpenId = id;
  const row = OWED.find((r) => String(r.id) === String(id));
  $("#owedWho").textContent = row ? row.who : "";
  $("#owedSummary").textContent = "Checking…";
  $("#owedPayBody").innerHTML = "";
  $("#owedPayEmpty").style.display = "none";
  $("#owedPayMode").value = "cash";
  $("#owedPayAmount").value = "";
  $("#owedPayReference").value = "";
  $("#owedPayDate").value = todayISO();
  $("#owedModal").classList.add("on");
  await refreshOwedModal();
}

/* Reads the entry back from the server rather than from OWED, so what the modal
   shows is what the database holds — including the case where the row was
   archived or edited from another tab since this page last loaded. */
async function refreshOwedModal() {
  if (owedOpenId == null) return;
  let r;
  try {
    r = await fetchJSON("/api/owed/" + owedOpenId + "/payments");
  } catch (err) {
    $("#owedSummary").textContent = "Could not load this one. Close it and try again.";
    return;
  }
  const e = r.entry;
  const settled = e.balance <= OWED_EPSILON;
  $("#owedWho").textContent = e.who;
  $("#owedArchive").textContent = e.archived ? "Put back on the list" : "Remove";
  $("#owedArchive").dataset.archived = e.archived ? "1" : "0";
  $("#owedSummary").textContent =
    `Owed ₹${inr(e.amount, true)} · paid ₹${inr(e.paid, true)} · ` +
    (settled ? "settled in full" : `₹${inr(e.balance, true)} still to pay`);
  /* Pre-filled with what is still to pay — the same courtesy openPay() does on
     the customer side. It is the number he means most of the time, and it is the
     one number that cannot trip the guard. */
  $("#owedPayAmount").value = settled ? "" : e.balance;

  const rows = r.payments || [];
  $("#owedPayBody").innerHTML = rows
    .map((p) => {
      /* An undone payment stays visible, struck through. Watching a row vanish
         leaves him wondering whether he imagined entering it; seeing his own
         correction sitting there is the point of undo being a flag. */
      const dead = p.status === "cancelled";
      return `<tr${dead ? ' style="opacity:.55"' : ""}>
    <td>${esc(dmy(p.paid_on))}</td>
    <td class="num"${dead ? ' style="text-decoration:line-through"' : ""}>${inr(p.amount, true)}</td>
    <td>${esc(owedModeLabel(p.mode))}${p.reference ? " · " + esc(p.reference) : ""}</td>
    <td>${dead ? '<span class="muted">Undone</span>' : `<button class="btn ghost sm" data-owed-undo="${p.id}">Undo</button>`}</td>
  </tr>`;
    })
    .join("");
  $("#owedPayEmpty").style.display = rows.length ? "none" : "block";
}

function closeOwedModal() {
  owedOpenId = null;
  $("#owedModal").classList.remove("on");
}
$("#owedClose").onclick = closeOwedModal;
$("#owedModal").addEventListener("click", (e) => {
  if (e.target.id === "owedModal") closeOwedModal();
});

/* Every control in the modal is disabled for the round trip, not just the button
   that was pressed — the Phase 2c and Phase 4 lesson. A second click on any of
   them while the first is in flight is the failure this prevents. */
const OWED_MODAL_CONTROLS = () => [
  $("#owedPayGo"),
  $("#owedPayMode"),
  $("#owedPayAmount"),
  $("#owedPayReference"),
  $("#owedPayDate"),
  $("#owedArchive"),
  $("#owedClose"),
];

$("#owedPayGo").onclick = async () => {
  if (owedOpenId == null) return;
  const amount = n($("#owedPayAmount").value);
  if (!amount || amount <= 0) return toast("Type how much was paid.", true);
  const controls = OWED_MODAL_CONTROLS();
  controls.forEach((c) => (c.disabled = true));
  try {
    await fetchJSON("/api/owed/" + owedOpenId + "/payments", {
      method: "POST",
      body: JSON.stringify({
        amount,
        mode: $("#owedPayMode").value,
        reference: $("#owedPayReference").value || null,
        paid_on: $("#owedPayDate").value || null,
      }),
    });
    $("#owedPayReference").value = "";
    toast("Payment recorded");
    await loadOwed();
    renderOwed();
    await refreshOwedModal();
  } catch (err) {
    toast(err.message || "Could not record that. Try again.", true);
  } finally {
    controls.forEach((c) => (c.disabled = false));
  }
};

$("#owedPayBody").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-owed-undo]");
  if (!btn) return;
  btn.disabled = true;
  try {
    await fetchJSON("/api/owed/payments/" + btn.dataset.owedUndo + "/cancel", { method: "POST" });
    toast("Payment undone");
    await loadOwed();
    renderOwed();
    await refreshOwedModal();
  } catch (err) {
    toast(err.message || "Could not undo that. Try again.", true);
    btn.disabled = false;
  }
});

$("#owedArchive").onclick = async () => {
  if (owedOpenId == null) return;
  /* Read off the button rather than out of OWED: the modal was filled from the
     server, and an archived entry is not in OWED at all unless "Show removed
     entries" is ticked. */
  const wasArchived = $("#owedArchive").dataset.archived === "1";
  const controls = OWED_MODAL_CONTROLS();
  controls.forEach((c) => (c.disabled = true));
  try {
    await fetchJSON("/api/owed/" + owedOpenId, {
      method: "PATCH",
      body: JSON.stringify({ archived: !wasArchived }),
    });
    toast(wasArchived ? "Put back on the list" : "Taken off the list — tick “Show removed entries” to bring it back");
    closeOwedModal();
    await loadOwed();
    renderOwed();
  } catch (err) {
    toast(err.message || "Could not do that. Try again.", true);
  } finally {
    controls.forEach((c) => (c.disabled = false));
  }
};

$("#owedAddBtn").onclick = async () => {
  const whoBox = $("#owedNewWho");
  const amountBox = $("#owedNewAmount");
  const who = whoBox.value.trim();
  const amount = n(amountBox.value);
  if (!who) {
    toast("Type who the money is owed to first.", true);
    whoBox.focus();
    return;
  }
  if (!amount || amount <= 0) {
    toast("Type how much is owed.", true);
    amountBox.focus();
    return;
  }
  const btn = $("#owedAddBtn");
  btn.disabled = true;
  whoBox.disabled = true;
  amountBox.disabled = true;
  try {
    await fetchJSON("/api/owed", { method: "POST", body: JSON.stringify({ who, amount }) });
    whoBox.value = "";
    amountBox.value = "";
    await loadOwed();
    renderOwed();
    toast("Added");
  } catch (err) {
    toast(err.message || "Could not add that. Try again.", true);
  } finally {
    btn.disabled = false;
    whoBox.disabled = false;
    amountBox.disabled = false;
  }
};
$("#owedNewWho").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("#owedNewAmount").focus();
});
$("#owedNewAmount").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("#owedAddBtn").click();
});

$("#owedShowArchived").onchange = (e) => {
  owedShowArchived = e.target.checked;
  loadOwed().then(() => {
    renderOwed();
  });
};

/* price history drawer */
function fmtDateTime(iso) {
  if (!iso) return "";
  return dmy(iso.slice(0, 10)) + " " + iso.slice(11, 16);
}
function sparklineSVG(values) {
  if (values.length < 2) return "";
  const w = 240,
    h = 44,
    pad = 5;
  const min = Math.min(...values),
    max = Math.max(...values);
  const range = max - min || 1;
  const pt = (v, i) => {
    const x = pad + (i / (values.length - 1)) * (w - 2 * pad);
    const y = h - pad - ((v - min) / range) * (h - 2 * pad);
    return [x, y];
  };
  const pts = values.map(pt);
  const rising = values[values.length - 1] >= values[0];
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="display:block;overflow:visible">
    <polyline points="${pts.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ")}" fill="none" stroke="var(--ink-soft)" stroke-width="1.6"/>
    ${pts.map((p, i) => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2.3" fill="${i === pts.length - 1 ? (rising ? "var(--green)" : "var(--stamp)") : "var(--ink-soft)"}"/>`).join("")}
  </svg>`;
}
async function openPriceHistory(id) {
  try {
    const { item, history } = await fetchJSON(`/api/items/${id}/price-history?kind=sale`);
    $("#phTitle").textContent = `Price history — ${item.description}${item.brand ? " — " + item.brand : ""}`;
    const values = history.map((h) => n(h.new_value));
    const seed = history.length ? n(history[0].new_value) : null;
    const current = n(item.sale);
    const movePct = seed ? ((current - seed) / seed) * 100 : null;
    $("#phSub").textContent = history.length
      ? `${history.length} change${history.length === 1 ? "" : "s"} recorded · ${
          movePct == null ? "—" : (movePct >= 0 ? "+" : "") + movePct.toFixed(1) + "%"
        } since seed (₹${inr(seed, true)} → ₹${inr(current, true)})`
      : "No price change recorded for this item yet.";
    $("#phSpark").innerHTML = sparklineSVG(values);
    $("#phBody").innerHTML = history.length
      ? history
          .map(
            (h) => `<tr><td>${esc(fmtDateTime(h.changed_at))}</td>
      <td class="num">${h.old_value == null ? "—" : inr(h.old_value, true)}</td>
      <td class="num">${inr(h.new_value, true)}</td>
      <td>${esc(h.source)}</td><td>${esc(h.reason || "")}</td></tr>`
          )
          .join("")
      : `<tr><td colspan="5" class="muted">Nothing recorded yet.</td></tr>`;
    $("#phModal").classList.add("on");
  } catch (err) {
    toast(err.message || "Could not load price history", true);
  }
}
$("#phClose").onclick = () => $("#phModal").classList.remove("on");
$("#phModal").addEventListener("click", (e) => {
  if (e.target.id === "phModal") $("#phModal").classList.remove("on");
});

/* offer */
["oSearch", "oCat", "oBrand", "oMinQty", "oMinVal", "oPct"].forEach((id) => {
  $("#" + id).addEventListener("input", renderOffer);
  $("#" + id).addEventListener("change", renderOffer);
});
$("#offerBody").addEventListener("change", (e) => {
  const c = e.target.closest("[data-ochk]");
  if (!c) return;
  if (c.checked) offerSel.add(c.dataset.ochk);
  else offerSel.delete(c.dataset.ochk);
  renderOffer();
});
$("#oAll").onclick = () => {
  offerFiltered().forEach((i) => offerSel.add(i.id));
  renderOffer();
};
$("#oNone").onclick = () => {
  offerSel.clear();
  renderOffer();
};
$("#oHeadChk").onchange = (e) => {
  if (e.target.checked) offerFiltered().forEach((i) => offerSel.add(i.id));
  else offerSel.clear();
  renderOffer();
};
$("#oPrint").onclick = printOffer;
$("#oSaveOffer").onclick = saveOffer;
$("#oCsv").onclick = () => {
  const rows = offerRows();
  if (!rows.length) return toast("Select some lines first", true);
  const pct = n($("#oPct").value) / 100;
  const out = [["Particulars", "Brand", "Category", "Qty", "Landing price", "Landing value", "Offer at " + n($("#oPct").value) + "%"]];
  rows.forEach((r) => out.push([r.description, r.brand, r.category, r.qty, r.cost, n(r.qty) * n(r.cost), n(r.qty) * n(r.cost) * pct]));
  download("desk-offer-" + ($("#oVendor").value || "vendor").replace(/\s+/g, "-").toLowerCase() + "-" + todayISO() + ".csv", toCSV(out));
  toast("Offer CSV downloaded");
};

/* bills */
["blSearch", "blType", "blFrom", "blTo"].forEach((id) => {
  $("#" + id).addEventListener("input", renderBills);
  $("#" + id).addEventListener("change", renderBills);
});
$("#billsBody").addEventListener("click", async (e) => {
  const p = e.target.closest("[data-reprint]"),
    pb = e.target.closest("[data-reprint-browser]"),
    v = e.target.closest("[data-voidb]"),
    pay = e.target.closest("[data-pay]");
  if (pay) {
    const b = lastBillsList.find((x) => x.id === pay.dataset.pay);
    if (b) openPay(b.id, b);
    return;
  }
  if (p) {
    // Awaited here (unlike the fire-and-forget call in saveBill(), which
    // intentionally doesn't hold up the rest of that flow) specifically so
    // this button can stay disabled for the full 3-5s PDF render — the
    // repeated-click problem FIX 2 exists for was 14 real print jobs fired
    // at exactly this button because nothing here showed the click had
    // registered.
    const b = lastBillsList.find((x) => x.id === p.dataset.reprint);
    const label = p.textContent;
    p.disabled = true;
    p.textContent = "Printing…";
    try {
      await silentPrint(p.dataset.reprint, `Bill ${b ? b.number : ""}`.trim());
    } finally {
      p.disabled = false;
      p.textContent = label;
    }
  }
  if (pb) {
    const label = pb.textContent;
    pb.disabled = true;
    pb.textContent = "Loading…";
    try {
      const { document: doc, lines, payments } = await fetchJSON(`/api/documents/${pb.dataset.reprintBrowser}`);
      doPrintBill(draftFromDocument(doc, lines, payments));
    } catch (err) {
      toast(err.message || "Could not load that bill", true);
    } finally {
      pb.disabled = false;
      pb.textContent = label;
    }
  }
  if (v) {
    const b = lastBillsList.find((x) => x.id === v.dataset.voidb);
    if (!b) return;
    if (!confirm("Cancel bill " + b.number + " and put the stock back?")) return;
    try {
      await fetchJSON(`/api/documents/${b.id}/cancel`, { method: "POST", body: JSON.stringify({ reason: null }) });
      await loadItems();
      renderBills();
      renderStock();
      renderSummary();
      toast("Bill cancelled · stock restored");
    } catch (err) {
      toast(err.message || "Could not cancel that bill", true);
    }
  }
});
// Full field set from the owner's feedback pass (11 Aug 2026) — this is a
// first cut of the accountant export, meant to replace what the
// accountant currently reads off the bill books, and expected to change
// once he's seen it. Every column here already comes back on GET
// /api/documents' `d.*` (see src/server.js) — no server change needed for
// this half of the export. Consignee columns are blank whenever a document
// used "same as recipient" (consignee_name is stored NULL in that case),
// which is exactly "consignee details where different" without extra logic.
$("#blCsv").onclick = () => {
  const rows = [[
    "Number", "Date", "Kind", "Party name", "Party GSTIN", "Party state", "Party state code",
    "Consignee name", "Consignee address", "Consignee GSTIN", "Consignee state", "Consignee state code",
    "Transport mode", "Payment mode", "Place of supply", "Discount type", "Discount value",
    "Taxable value", "CGST", "SGST", "IGST", "Round off", "Total", "Note", "Status",
  ]];
  lastBillsList.forEach((b) =>
    rows.push([
      b.number, b.doc_date, kindLabel(b.kind), b.party_name, b.party_gstin, b.party_state, b.party_state_code,
      b.consignee_name, b.consignee_address, b.consignee_gstin, b.consignee_state, b.consignee_state_code,
      b.transport_mode, b.payment_mode, b.place_of_supply, b.discount_type, b.discount_value,
      b.taxable, b.cgst, b.sgst, b.igst, b.round_off, b.total, b.note, b.status === "cancelled" ? "Cancelled" : "Live",
    ])
  );
  download("desk-bills-" + todayISO() + ".csv", toCSV(rows));
  toast("Bills CSV downloaded");
};
// Line-level companion export — same kind/q/from/to filters as the bills
// list above (via /api/reports/document-lines), so both files cover exactly
// the same date range from the same screen.
$("#blCsvLines").onclick = async () => {
  const params = new URLSearchParams();
  const ty = $("#blType").value,
    q = $("#blSearch").value.trim(),
    f = $("#blFrom").value,
    t = $("#blTo").value;
  if (ty) params.set("kind", ty);
  if (q) params.set("q", q);
  if (f) params.set("from", f);
  if (t) params.set("to", t);
  try {
    const { lines } = await fetchJSON("/api/reports/document-lines?" + params.toString());
    const rows = [["Document number", "Date", "Kind", "Party", "Line no", "Particulars", "HSN", "Qty", "Unit", "Rate", "GST%", "Amount", "Status"]];
    lines.forEach((l) =>
      rows.push([l.doc_number, l.doc_date, kindLabel(l.kind), l.party_name, l.line_no, l.description, l.hsn, l.qty, l.unit, l.rate, l.gst_rate, l.amount, l.status === "cancelled" ? "Cancelled" : "Live"])
    );
    download("desk-bill-lines-" + todayISO() + ".csv", toCSV(rows));
    toast("Bill lines CSV downloaded");
  } catch (err) {
    toast(err.message || "Could not export bill lines", true);
  }
};
// Phase 10 — the accountant workbook. Same four filters as the two CSV
// buttons beside it, read from the same four fields, so all three files from
// this bar cover exactly the same set of bills.
//
// Raw fetch() rather than fetchJSON(), because the body is a spreadsheet, not
// JSON. The server builds the whole workbook in memory and only then writes a
// byte, so a failure arrives as a normal JSON error with a non-2xx status
// rather than as a truncated file that Excel would refuse to open — which is
// why reading res.ok first is safe here.
//
// The button is disabled for the whole round trip and restored in a finally,
// the same shape as the reprint button. A workbook over a wide range takes a
// visible moment, and this is the screen whose defining problem is a man
// clicking repeatedly at anything that looks idle.
$("#blXlsx").onclick = async (e) => {
  const btn = e.currentTarget;
  const label = btn.textContent;
  const params = new URLSearchParams();
  const ty = $("#blType").value,
    q = $("#blSearch").value.trim(),
    f = $("#blFrom").value,
    t = $("#blTo").value;
  if (ty) params.set("kind", ty);
  if (q) params.set("q", q);
  if (f) params.set("from", f);
  if (t) params.set("to", t);
  btn.disabled = true;
  btn.textContent = "Preparing…";
  try {
    const res = await fetch("/api/reports/accountant-export.xlsx?" + params.toString());
    if (!res.ok) {
      let msg = "Could not build the accountant file";
      try {
        const body = await res.json();
        if (body && body.error) msg = body.error;
      } catch (_) {
        /* a non-JSON error body is not worth a second failure */
      }
      throw new Error(msg);
    }
    // Content-Disposition is what the server named it; the fallback keeps a
    // useful name rather than "download" if a proxy ever strips the header.
    const cd = res.headers.get("Content-Disposition") || "";
    const m = /filename="?([^";]+)"?/i.exec(cd);
    const name = m ? m[1] : "desk-accountant-" + todayISO() + ".xlsx";
    downloadBlob(name, await res.blob());
    toast("Accountant file downloaded — " + name);
  } catch (err) {
    toast(err.message || "Could not build the accountant file", true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
};

/* setup */
$("#btnSaveSettings").onclick = async () => {
  try {
    const { settings } = await fetchJSON("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        shop_name: $("#cName").value,
        shop_tag: $("#cTag").value,
        shop_address: $("#cAddr").value,
        shop_registered_address: $("#cRegAddr").value,
        shop_phone: $("#cPhone").value,
        shop_mobile: $("#cMob").value,
        shop_email: $("#cMail").value,
        shop_gstin: $("#cGst").value,
        shop_pan: $("#cPan").value,
        shop_state: $("#cState").value,
        shop_state_code: $("#cStateCode").value,
        mantra: $("#cMantra").value,
        show_mantra: $("#cShowMantra").checked ? "1" : "0",
      }),
    });
    SETTINGS = settings;
    renderPreview();
    toast("Shop details saved");
  } catch (err) {
    toast(err.message || "Could not save shop details", true);
  }
};
$("#btnSaveGstDef").onclick = async () => {
  try {
    const { settings } = await fetchJSON("/api/settings", { method: "PUT", body: JSON.stringify({ gst_default: $("#cGstDef").value }) });
    SETTINGS = settings;
    toast("Default GST% saved");
  } catch (err) {
    toast(err.message || "Could not save", true);
  }
};
$("#btnSaveBank").onclick = async () => {
  try {
    const { settings } = await fetchJSON("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        bank_name: $("#cBankName").value,
        bank_branch: $("#cBankBranch").value,
        bank_ifsc: $("#cBankIfsc").value,
        bank_account_no: $("#cBankAcct").value,
      }),
    });
    SETTINGS = settings;
    renderPreview();
    toast("Bank details saved");
  } catch (err) {
    toast(err.message || "Could not save bank details", true);
  }
};
$("#btnSaveHsn").onclick = async () => {
  for (const [label, val] of [
    ["Tyre", $("#hsnTyre").value],
    ["Tube / Flap", $("#hsnTube").value],
    ["Battery", $("#hsnBatt").value],
    ["Oil / Lubricant", $("#hsnOil").value],
    ["Other", $("#hsnOther").value],
  ]) {
    const e = hsnError(val);
    if (e) return toast(`${label}: ${e}`, true);
  }
  try {
    const { settings } = await fetchJSON("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        "hsn_default:Tyre": $("#hsnTyre").value,
        "hsn_default:Tube / Flap": $("#hsnTube").value,
        "hsn_default:Battery": $("#hsnBatt").value,
        "hsn_default:Oil / Lubricant": $("#hsnOil").value,
        "hsn_default:Other": $("#hsnOther").value,
        hsn_summary_depth: $("#hsnSummaryDepth").value,
      }),
    });
    SETTINGS = settings;
    renderPreview();
    toast("HSN defaults saved");
  } catch (err) {
    toast(err.message || "Could not save HSN defaults", true);
  }
};
$("#btnRefreshPrinters").onclick = async () => {
  try {
    await loadPrinters();
    renderPrinterOptions();
    refreshPrinterStatus();
    toast(PRINTERS.length ? `${PRINTERS.length} printer(s) found` : "No printers found");
  } catch (err) {
    toast(err.message || "Could not list printers", true);
  }
};
$("#btnSavePrinter").onclick = async () => {
  try {
    const { settings } = await fetchJSON("/api/settings", { method: "PUT", body: JSON.stringify({ printer_name: $("#cPrinter").value }) });
    SETTINGS = settings;
    refreshPrinterStatus();
    toast($("#cPrinter").value ? "Printer saved" : "Printer cleared — will use the system default");
  } catch (err) {
    toast(err.message || "Could not save printer", true);
  }
};
$("#btnSaveShrinkFloor").onclick = async () => {
  const v = Number($("#cShrinkFloor").value);
  if (!isFinite(v) || v <= 0 || v > 100) return toast("Enter a number between 1 and 100", true);
  try {
    const { settings } = await fetchJSON("/api/settings", { method: "PUT", body: JSON.stringify({ invoice_shrink_floor_pct: v }) });
    SETTINGS = settings;
    toast(`Tax invoice shrink floor saved at ${v}%`);
  } catch (err) {
    toast(err.message || "Could not save shrink floor", true);
  }
};
$("#btnSetEstStart").onclick = async () => {
  const v = Number($("#cEstStart").value);
  if (!v || v < 1) return toast("Enter the next estimate number", true);
  try {
    await fetchJSON("/api/counters/EST/start", { method: "POST", body: JSON.stringify({ next_value: v }) });
    await loadCounters();
    renderSetup();
    toast("Estimate numbering starts at " + v);
  } catch (err) {
    toast(err.message || "Could not set the starting number", true);
  }
};

/* ============================ backups & email (Phase 6) ============================ */
$("#btnSaveBackupDir").onclick = async () => {
  try {
    const { settings } = await fetchJSON("/api/settings", { method: "PUT", body: JSON.stringify({ backup_dir: $("#cBackupDir").value.trim() }) });
    SETTINGS = settings;
    await loadOpsStatus();
    renderOpsHealth();
    toast($("#cBackupDir").value.trim() ? "Backup folder saved" : "Backup folder cleared — back to auto-detected");
  } catch (err) {
    toast(err.message || "Could not save the backup folder", true);
  }
};
$("#btnBackupNow").onclick = async () => {
  toast("Backing up…");
  try {
    await fetchJSON("/api/ops/backup", { method: "POST" });
    await loadOpsStatus();
    renderOpsHealth();
    toast("Backup written");
  } catch (err) {
    await loadOpsStatus().catch(() => {});
    renderOpsHealth();
    toast(err.message || "Backup failed", true);
  }
};
$("#btnExportNow").onclick = async () => {
  toast("Running weekly export…");
  try {
    await fetchJSON("/api/ops/weekly-export", { method: "POST" });
    await loadOpsStatus();
    renderOpsHealth();
    toast("Weekly export written");
  } catch (err) {
    await loadOpsStatus().catch(() => {});
    renderOpsHealth();
    toast(err.message || "Weekly export failed", true);
  }
};
$("#btnSaveEmail").onclick = async () => {
  try {
    const { settings } = await fetchJSON("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        smtp_sender_email: $("#cSmtpEmail").value.trim(),
        smtp_app_password: $("#cSmtpPass").value,
        email_recipient_1: $("#cRecip1").value.trim(),
        email_recipient_2: $("#cRecip2").value.trim(),
        email_recipient_3: $("#cRecip3").value.trim(),
        email_attach_backup: $("#cAttachBackup").value,
      }),
    });
    SETTINGS = settings;
    toast("Email settings saved");
  } catch (err) {
    toast(err.message || "Could not save email settings", true);
  }
};
$("#btnTestEmail").onclick = async () => {
  toast("Sending test email…");
  try {
    await fetchJSON("/api/ops/test-email", { method: "POST" });
    await loadOpsStatus();
    renderOpsHealth();
    toast("Test email sent — check the recipients' inboxes");
  } catch (err) {
    await loadOpsStatus().catch(() => {});
    renderOpsHealth();
    toast(err.message || "Could not send the test email", true);
  }
};

/* ============================ price movement & bulk revision ============================ */
let PRICEMOVE = [];
let pmSel = new Set();
let pmSort = { field: "change_pct", dir: "desc" };
let bulkPreviewReady = false;
let lastBulk = null;

async function loadPriceMovement() {
  const { items } = await fetchJSON("/api/reports/price-movement");
  PRICEMOVE = items;
}
function pmFiltered() {
  const q = $("#pmSearch").value.trim().toLowerCase(),
    cat = $("#pmCat").value,
    br = $("#pmBrand").value,
    from = $("#pmFrom").value,
    to = $("#pmTo").value,
    mrpOnly = $("#pmMrpOnly").checked;
  return PRICEMOVE.filter((it) => {
    if (cat && it.category !== cat) return false;
    if (br && it.brand !== br) return false;
    if (mrpOnly && !it.still_at_mrp) return false;
    if (q && ![it.description, it.brand, it.category].join(" ").toLowerCase().includes(q)) return false;
    if (from && (!it.last_changed_at || it.last_changed_at.slice(0, 10) < from)) return false;
    if (to && (!it.last_changed_at || it.last_changed_at.slice(0, 10) > to)) return false;
    return true;
  });
}
function pmSortList(list) {
  const { field, dir } = pmSort;
  const mul = dir === "asc" ? 1 : -1;
  return [...list].sort((a, b) => {
    const av = a[field],
      bv = b[field];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    if (typeof av === "string") return mul * av.localeCompare(bv);
    return mul * (av - bv);
  });
}
function renderPriceMovement() {
  fillSelect($("#pmCat"), CATS, "All categories");
  fillSelect($("#pmBrand"), brands(), "All brands");

  const filtered = pmFiltered();
  const list = pmSortList(filtered);
  $("#pmBody").innerHTML = list
    .map((it) => {
      const chg = it.change_pct;
      const color = chg == null ? "" : chg > 0 ? "var(--green)" : chg < 0 ? "var(--stamp)" : "";
      return `<tr>
      <td><input type="checkbox" data-pchk="${it.id}"${pmSel.has(it.id) ? " checked" : ""}></td>
      <td>${esc(it.description)}${it.still_at_mrp ? ' <span class="pill warn">at MRP</span>' : ""}</td>
      <td>${esc(it.brand || "")}</td>
      <td><span class="pill ${CATCLASS[it.category] || "other"}">${esc(it.category)}</span></td>
      <td class="num">${it.seed_sale == null ? "—" : inr(it.seed_sale, true)}</td>
      <td class="num">${it.current_sale == null ? "—" : inr(it.current_sale, true)}</td>
      <td class="num" style="color:${color}">${it.change_rupees == null ? "—" : (it.change_rupees >= 0 ? "+" : "") + inr(it.change_rupees, true)}</td>
      <td class="num" style="color:${color}">${chg == null ? "—" : (chg >= 0 ? "+" : "") + chg.toFixed(1) + "%"}</td>
      <td class="num">${inr(it.revisions)}</td>
      <td class="num">${
        it.days_since_last_revision == null ? "—" : inr(it.days_since_last_revision) + "d" + (it.revisions === 0 ? " (seed)" : "")
      }</td>
    </tr>`;
    })
    .join("");
  $("#pmEmpty").style.display = list.length ? "none" : "block";

  $$("#pmTbl th.sortable").forEach((th) => {
    th.classList.toggle("sort-asc", th.dataset.sort === pmSort.field && pmSort.dir === "asc");
    th.classList.toggle("sort-desc", th.dataset.sort === pmSort.field && pmSort.dir === "desc");
  });

  $("#pmSummary").textContent = `${list.length} of ${PRICEMOVE.length} items shown`;
  $("#pmSelCount").textContent = pmSel.size;
  invalidateBulkPreview();
}
$("#pmTbl thead").addEventListener("click", (e) => {
  const th = e.target.closest("th.sortable");
  if (!th) return;
  const field = th.dataset.sort;
  if (pmSort.field === field) {
    pmSort.dir = pmSort.dir === "asc" ? "desc" : "asc";
  } else {
    pmSort.field = field;
    pmSort.dir = field === "description" || field === "brand" || field === "category" ? "asc" : "desc";
  }
  renderPriceMovement();
});
["pmSearch", "pmCat", "pmBrand", "pmFrom", "pmTo", "pmMrpOnly"].forEach((id) => {
  $("#" + id).addEventListener("input", renderPriceMovement);
  $("#" + id).addEventListener("change", renderPriceMovement);
});
$("#pmBody").addEventListener("change", (e) => {
  const c = e.target.closest("[data-pchk]");
  if (!c) return;
  if (c.checked) pmSel.add(c.dataset.pchk);
  else pmSel.delete(c.dataset.pchk);
  $("#pmSelCount").textContent = pmSel.size;
  invalidateBulkPreview();
});
$("#pmAll").onclick = () => {
  pmFiltered().forEach((i) => pmSel.add(i.id));
  renderPriceMovement();
};
$("#pmNone").onclick = () => {
  pmSel.clear();
  renderPriceMovement();
};
$("#pmHeadChk").onchange = (e) => {
  if (e.target.checked) pmFiltered().forEach((i) => pmSel.add(i.id));
  else pmSel.clear();
  renderPriceMovement();
};
$("#pmCsv").onclick = () => {
  const rows = [["Particulars", "Brand", "Category", "Seed sale", "Current sale", "Change Rs", "Change %", "Revisions", "Days since last revision"]];
  pmSortList(pmFiltered()).forEach((it) =>
    rows.push([
      it.description,
      it.brand,
      it.category,
      it.seed_sale,
      it.current_sale,
      it.change_rupees,
      it.change_pct == null ? "" : it.change_pct.toFixed(1),
      it.revisions,
      it.days_since_last_revision,
    ])
  );
  download("desk-price-movement-" + todayISO() + ".csv", toCSV(rows));
  toast("Price movement CSV downloaded");
};

/* bulk revision */
function invalidateBulkPreview() {
  bulkPreviewReady = false;
  $("#brApply").disabled = true;
  $("#brPreviewBox").innerHTML = "";
}
["brMode", "brValue", "brRevised", "brReason"].forEach((id) => {
  $("#" + id).addEventListener("input", invalidateBulkPreview);
  $("#" + id).addEventListener("change", invalidateBulkPreview);
});
function computeBulkPlan() {
  const mode = $("#brMode").value;
  const value = n($("#brValue").value);
  const revisedHandling = $("#brRevised").value;
  const targets = PRICEMOVE.filter((it) => pmSel.has(it.id));
  const plan = targets.map((it) => {
    if (it.current_sale == null) return Object.assign({}, it, { action: "skip", why: "no sale price set" });
    if (it.revisions > 0 && revisedHandling === "skip") {
      return Object.assign({}, it, { action: "skip", why: "already has a manual revision" });
    }
    let newSale = mode === "percent" ? it.current_sale * (1 + value / 100) : it.current_sale + value;
    newSale = Math.round(newSale * 100) / 100;
    if (newSale < 0) return Object.assign({}, it, { action: "skip", why: "would go negative" });
    return Object.assign({}, it, { action: "apply", newSale: newSale });
  });
  return { mode, value, revisedHandling, plan };
}
$("#brPreview").onclick = () => {
  if (!pmSel.size) return toast("Select some items in the table above first", true);
  const value = n($("#brValue").value);
  if (!value) return toast("Enter a non-zero change", true);
  if (!$("#brReason").value.trim()) return toast("A reason is required", true);
  const { plan } = computeBulkPlan();
  const applying = plan.filter((p) => p.action === "apply");
  const skipping = plan.filter((p) => p.action === "skip");
  const revisedCount = plan.filter((p) => p.revisions > 0).length;
  $("#brPreviewBox").innerHTML = `
    <p class="muted">${applying.length} item(s) will be revised · ${skipping.length} skipped · ${revisedCount} of the selection already carr${
    revisedCount === 1 ? "ies" : "y"
  } a manual revision (handled per your choice above).</p>
    <div class="scroll"><table><thead><tr><th>Particulars</th><th class="num">Current ₹</th><th class="num">New ₹</th><th>Note</th></tr></thead>
    <tbody>${plan
      .map(
        (p) => `<tr${p.action === "skip" ? ' style="opacity:.55"' : ""}>
      <td>${esc(p.description)}</td><td class="num">${p.current_sale == null ? "—" : inr(p.current_sale, true)}</td>
      <td class="num">${p.action === "apply" ? inr(p.newSale, true) : "—"}</td>
      <td>${p.action === "skip" ? esc(p.why) : p.revisions > 0 ? "already revised — applied relative to current price" : ""}</td>
    </tr>`
      )
      .join("")}</tbody></table></div>`;
  bulkPreviewReady = applying.length > 0;
  $("#brApply").disabled = !bulkPreviewReady;
};
$("#brApply").onclick = async () => {
  if (!bulkPreviewReady) return;
  const { mode, value, revisedHandling, plan } = computeBulkPlan();
  const itemIds = plan.filter((p) => p.action === "apply").map((p) => p.id);
  const reason = $("#brReason").value.trim();
  if (!itemIds.length || !reason) return;
  $("#brApply").disabled = true;
  try {
    const { batchId, applied, skipped } = await fetchJSON("/api/items/bulk-price-revision", {
      method: "POST",
      body: JSON.stringify({ item_ids: itemIds, mode, value, revised_handling: revisedHandling, reason }),
    });
    await Promise.all([loadItems(), loadPriceMovement()]);
    pmSel.clear();
    $("#brValue").value = "";
    $("#brReason").value = "";
    renderStock();
    renderPriceMovement();
    lastBulk = { batchId, applied, skipped };
    renderLastBulkCard();
    toast(`${applied.length} price(s) revised${skipped.length ? `, ${skipped.length} skipped` : ""}`);
  } catch (err) {
    toast(err.message || "Bulk revision failed", true);
    $("#brApply").disabled = false;
  }
};
function renderLastBulkCard() {
  if (!lastBulk) {
    $("#lastBulkCard").style.display = "none";
    return;
  }
  $("#lastBulkInfo").textContent = `${lastBulk.applied.length} item(s) revised${
    lastBulk.skipped.length ? ` · ${lastBulk.skipped.length} skipped` : ""
  } · batch ${lastBulk.batchId}`;
  $("#lastBulkCard").style.display = "block";
}
$("#btnUndoBulk").onclick = async () => {
  if (!lastBulk) return;
  if (!confirm(`Undo this bulk revision? ${lastBulk.applied.length} item price(s) will be reverted.`)) return;
  try {
    const { reversed, skipped } = await fetchJSON(`/api/price-history/batches/${lastBulk.batchId}/undo`, { method: "POST" });
    await Promise.all([loadItems(), loadPriceMovement()]);
    renderStock();
    renderPriceMovement();
    lastBulk = null;
    renderLastBulkCard();
    toast(`${reversed.length} price(s) reverted${skipped.length ? `, ${skipped.length} could not be (changed again since)` : ""}`);
  } catch (err) {
    toast(err.message || "Could not undo", true);
  }
};

/* realised margin — the Price history tab's range report. Every figure here
   comes from src/margin.js via GET /api/reports/realised-margin, including
   the Total row; nothing on this page recomputes margin, and the totals are
   deliberately NOT re-added from the rows above, so this card, the Summary
   tab's "Today's margin" and the 8pm email are all reading one calculation.

   The numbers this card shows changed on 23 Aug 2026. Until then the
   endpoint's revenue was SUM(document_lines.amount) — qty x rate,
   PRE-discount and GST-inclusive on a tax invoice — which overstated margin
   across all live bills by 2.4 percentage points, 13.82% against a true
   11.45%. The shape of the response did not change, only its correctness. */
async function renderRealisedMargin() {
  const params = new URLSearchParams();
  const from = $("#rmFrom").value,
    to = $("#rmTo").value;
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  try {
    const r = await fetchJSON("/api/reports/realised-margin?" + params.toString());
    const categories = r.categories || [];
    const t = r.totals || { documents: 0, units: 0, revenue: 0, cost: 0, margin: 0, marginPct: null };
    const rows = categories
      .map((c) => {
        const margin = c.revenue - c.cost;
        const marginPct = c.revenue ? (margin / c.revenue) * 100 : null;
        return `<tr><td><span class="pill ${CATCLASS[c.category] || "other"}">${esc(c.category)}</span></td>
        <td class="num">${inr(c.units)}</td><td class="num">${inr(c.revenue)}</td><td class="num">${inr(c.cost)}</td>
        <td class="num">${inr(margin)}</td><td class="num">${marginPct == null ? "—" : marginPct.toFixed(1) + "%"}</td></tr>`;
      })
      .join("");
    $("#rmBody").innerHTML =
      (rows || `<tr><td colspan="6" class="muted">No billed lines with a landing price snapshot yet.</td></tr>`) +
      (categories.length
        ? `<tr style="font-weight:700"><td>Total</td><td class="num">${inr(t.units)}</td><td class="num">${inr(t.revenue)}</td>
        <td class="num">${inr(t.cost)}</td><td class="num">${inr(t.margin)}</td><td class="num">${
            t.marginPct == null ? "—" : t.marginPct.toFixed(1) + "%"
          }</td></tr>`
        : "");
    const u = r.unmeasured || { lines: 0, revenue: 0 };
    const est = (r.estimates && r.estimates.revenue) || 0;
    const notes = [];
    if (r.reconciled === false) {
      notes.push(
        `<span style="color:var(--stamp);font-weight:600">These figures could not be checked against the saved bills, so treat them as unreliable until that is looked at.</span>`
      );
    }
    if (categories.length) {
      notes.push(
        `On estimates ₹${inr(est)} · on tax invoices ₹${inr(Math.max(0, t.revenue - est))} · across ${inr(t.documents)} bill${t.documents === 1 ? "" : "s"}.`
      );
      notes.push(
        u.lines
          ? `${inr(u.lines)} line${u.lines === 1 ? "" : "s"} worth ₹${inr(u.revenue)} ${u.lines === 1 ? "has" : "have"} no landing price on record and ${u.lines === 1 ? "is" : "are"} not counted above.`
          : `Every line in this range has a landing price on record.`
      );
    }
    $("#rmNote").innerHTML = notes.join(" ");
  } catch (e) {
    $("#rmNote").innerHTML = "";
    toast("Could not load realised margin", true);
  }
}
["rmFrom", "rmTo"].forEach((id) => $("#" + id).addEventListener("change", renderRealisedMargin));

/* import modal */
function openImp() {
  $("#impModal").classList.add("on");
}
function closeImp() {
  $("#impModal").classList.remove("on");
  $("#impText").value = "";
  $("#impMap").style.display = "none";
  $("#impPrev").innerHTML = "";
  $("#impGo").style.display = "none";
  imp = null;
}
$("#btnImport").onclick = openImp;
$("#btnImport2").onclick = openImp;
$("#impClose").onclick = closeImp;
$("#impModal").addEventListener("click", (e) => {
  if (e.target.id === "impModal") closeImp();
});
$("#impFile").onchange = (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = () => {
    $("#impText").value = r.result;
    impRead(r.result);
  };
  r.readAsText(f);
};
$("#impParse").onclick = () => {
  const t = $("#impText").value.trim();
  if (!t) return toast("Paste CSV rows or choose a file", true);
  impRead(t);
};
$("#impMap").addEventListener("change", (e) => {
  if (e.target.dataset.map) {
    imp.map[e.target.dataset.map] = +e.target.value;
    impPreview();
  }
  if (e.target.hasAttribute("data-defcat")) {
    imp.defCat = e.target.value;
    impPreview();
  }
});
$("#impGo").onclick = async () => {
  if (!imp || !imp.ready || !imp.ready.length) return toast("Nothing to import", true);
  if (imp.map.desc < 0) return toast("Choose which column holds the particulars", true);
  const rows = imp.ready.map(impRow);
  try {
    const { created, skipped } = await fetchJSON("/api/items/import", { method: "POST", body: JSON.stringify({ rows }) });
    await loadItems();
    closeImp();
    renderStock();
    toast(`${created} item(s) imported${skipped ? `, ${skipped} skipped` : ""}`);
    go("stock");
  } catch (err) {
    toast(err.message || "Import failed", true);
  }
};

/* ============================ purchase batch import ============================ */
// Line entry is the default path (12 Aug 2026 rebuild): the owner receives a
// PAPER vendor invoice and would otherwise have to type it into a
// spreadsheet before this screen could read it — extra work and an extra
// place for typos, for someone who already knows how to search and pick an
// item because he does it on every bill. purPick* below reuses that exact
// interaction (searchItems(), the same .picker/.results markup and
// keyboard model as #pick on the Make a bill screen), just with a different
// per-line shape (qty + rate, rate defaulting to cost not sale) and a
// different destination (adjustStock()/setPrice() via
// POST /api/purchases/import, not a document).
//
// CSV import is kept as a secondary path, collapsed behind "Paste CSV
// instead" (#purCsvToggle) — useful when a batch already exists as a file,
// but no longer the default or the obvious action. Everything from
// PURCHASE_FIELDS through purRead() below is that CSV path, unchanged from
// before this rebuild except for the toggle that now hides it: each CSV row
// is matched against ITEMS with a simple word-overlap guess, but nothing is
// written until the operator has seen and confirmed (or corrected) every
// match — see purRenderPreview() and /api/purchases/import in src/server.js.
const PURCHASE_FIELDS = [
  { k: "desc", label: "Particulars / description", hints: ["particular", "description", "item", "product", "name", "desc"], need: true },
  { k: "hsn", label: "HSN", hints: ["hsn", "sac"] },
  { k: "qty", label: "Quantity", hints: ["qty", "quantity", "nos", "pcs"], need: true },
  { k: "rate", label: "Landing price", hints: ["rate", "cost", "price", "purchase", "landing"], need: true },
  { k: "gst", label: "GST %", hints: ["gst", "tax", "rate%"] },
];
let pur = null;

function purRow(r) {
  const g = (k) => {
    const i = pur.map[k];
    return i >= 0 ? String(r[i] == null ? "" : r[i]).trim() : "";
  };
  const num = (v) => {
    const x = parseFloat(String(v).replace(/[^0-9.\-]/g, ""));
    return isFinite(x) ? x : 0;
  };
  return { desc: g("desc"), hsn: g("hsn"), qty: num(g("qty")), rate: num(g("rate")), gst: pur.map.gst >= 0 ? num(g("gst")) : Number(SETTINGS.gst_default) || 18 };
}
// Simple similarity guess, not a database lookup — a starting point the
// operator must confirm or correct in the preview table, never applied
// silently (the whole point of the "show me the matches" requirement).
// Partial-match scoring only counts alphabetic words, not bare numbers —
// tyre/tube particulars are mostly size digits ("100 80 12 ..."), which
// many unrelated items share, so scoring on numeric overlap alone produced
// false-positive matches between different products that just happen to be
// the same size. Raw overlap count isn't enough either: a couple of
// generic words shared with an unrelated item (e.g. both descriptions
// happen to contain "new" and "tyre") could still clear a small fixed
// count. Jaccard similarity (shared words / all distinct words across
// both) demands the overlap be a real fraction of each description, not
// just a couple of incidental words.
function purBestMatch(desc) {
  const dWords = new Set(desc.trim().toLowerCase().split(/\s+/).filter((w) => w && /[a-z]/.test(w)));
  if (!dWords.size) return null;
  let best = null,
    bestScore = 0;
  ITEMS.forEach((it) => {
    if (it.archived) return;
    const iNorm = (it.description || "").trim().toLowerCase();
    if (!iNorm) return;
    let score = 0;
    if (iNorm === desc.trim().toLowerCase()) {
      score = 100;
    } else {
      const iWords = new Set(iNorm.split(/\s+/).filter((w) => w && /[a-z]/.test(w)));
      if (iWords.size) {
        const shared = [...iWords].filter((w) => dWords.has(w)).length;
        const union = new Set([...iWords, ...dWords]).size;
        score = union ? (shared / union) * 100 : 0;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  });
  return bestScore >= 50 ? best : null;
}
function purComputeReady() {
  const rows = pur.rows.filter((r) => {
    const i = pur.map.desc;
    return i >= 0 && String(r[i] || "").trim() !== "";
  });
  pur.ready = rows.map((r) => {
    const row = purRow(r);
    const match = purBestMatch(row.desc);
    return Object.assign({}, row, { matchId: match ? match.id : "" });
  });
}
function purRenderPreview() {
  const sortedItems = ITEMS.filter((i) => !i.archived)
    .slice()
    .sort((a, b) => a.description.localeCompare(b.description));
  const optHTML = (selectedId) =>
    sortedItems
      .map((it) => `<option value="${it.id}"${it.id === selectedId ? " selected" : ""}>${esc(it.description)}${it.brand ? " — " + esc(it.brand) : ""} (${esc(it.category)})</option>`)
      .join("");
  $("#purPrev").innerHTML = `<p class="muted"><b>${pur.ready.length}</b> row(s) ready. Confirm or correct each match below — nothing is written until you click Import.</p>
    <div class="scroll"><table><thead><tr>
      <th style="min-width:160px">Particulars (CSV)</th><th style="width:70px">HSN</th><th class="num" style="width:56px">Qty</th>
      <th class="num" style="width:76px">Landing price</th><th class="num" style="width:56px">GST%</th>
      <th style="min-width:230px">Match</th><th style="min-width:130px">Stock</th><th style="min-width:150px">Landing</th>
    </tr></thead><tbody>
    ${pur.ready
      .map((p, i) => {
        const item = p.matchId ? ITEMS.find((x) => x.id === p.matchId) : null;
        const stockChange = item ? `${inr(item.qty)} → ${inr(n(item.qty) + p.qty)}` : `0 → ${inr(p.qty)} (new item)`;
        const costChange = item ? `${item.cost == null ? "—" : inr(item.cost, true)} → ${inr(p.rate, true)}` : `— → ${inr(p.rate, true)} (new item)`;
        return `<tr>
        <td>${esc(p.desc)}</td><td>${esc(p.hsn)}</td><td class="num">${inr(p.qty)}</td><td class="num">${inr(p.rate, true)}</td><td class="num">${inr(p.gst)}</td>
        <td><select data-purmatch="${i}"><option value=""${!p.matchId ? " selected" : ""}>— create new item —</option>${optHTML(p.matchId)}</select></td>
        <td>${stockChange}</td><td>${costChange}</td>
      </tr>`;
      })
      .join("")}
    </tbody></table></div>`;
}
function purPreview() {
  purComputeReady();
  purRenderPreview();
}
function purRead(text) {
  const rows = parseCSV(text);
  if (rows.length < 2) {
    toast("Need a header row and at least one data row", true);
    return;
  }
  let hi = 0;
  for (let i = 0; i < Math.min(rows.length, 8); i++) {
    const filled = rows[i].filter((c) => String(c).trim() !== "").length;
    if (filled >= Math.max(2, Math.floor(rows[i].length * 0.4))) {
      hi = i;
      break;
    }
  }
  const headers = rows[hi].map((h, i) => String(h).trim() || "Column " + (i + 1));
  pur = { headers, rows: rows.slice(hi + 1), map: {} };
  PURCHASE_FIELDS.forEach((f) => {
    pur.map[f.k] = guess(headers, f.hints);
  });
  $("#purMap").style.display = "block";
  $("#purMap").innerHTML = `<h3 style="font-size:12px;letter-spacing:.13em;text-transform:uppercase;color:var(--ink-soft)">Match the columns</h3>
    <div class="row">${PURCHASE_FIELDS.map(
      (f) => `<div class="f" style="flex:1 1 170px"><label>${f.label}${f.need ? " *" : ""}</label>
      <select data-purmap="${f.k}"><option value="-1">— not in file —</option>
      ${pur.headers.map((h, i) => `<option value="${i}"${pur.map[f.k] === i ? " selected" : ""}>${esc(h)}</option>`).join("")}</select></div>`
    ).join("")}</div>`;
  purPreview();
  $("#purGo").style.display = "inline-block";
}
/* ---- line entry (the default path) ---- */
// { item_id: string|null, desc, qty, rate, category?, hsn?, isNew? } — a
// matched line carries only what changes (qty/rate); a new-item line also
// carries category/hsn since createItem() needs them and there's no
// existing item to fall back to. Nothing here touches ITEMS or the server
// until Import is clicked.
let purLines = [];
let purPickList = [];
let purPickIdx = -1;

function purClosePick() {
  purPickList = [];
  purPickIdx = -1;
  $("#purPickRes").style.display = "none";
}
function purRenderPick(query) {
  const box = $("#purPickRes");
  const hasQuery = !!(query && query.trim());
  const matchRows = purPickList
    .map(
      (it, i) => `<div data-pi="${i}" class="${i === purPickIdx ? "sel" : ""}">
    <div><b>${esc(it.description)}</b> ${it.brand ? `— ${esc(it.brand)}` : ""}</div>
    <div class="r2">${esc(it.category)} · in stock ${inr(it.qty)} · cost ${it.cost == null ? "—" : "₹" + inr(it.cost, true)}</div>
  </div>`
    )
    .join("");
  const addNewIdx = purPickList.length;
  const addNewRow = hasQuery
    ? `<div data-pi="${addNewIdx}" class="${purPickIdx === addNewIdx ? "sel" : ""}" style="font-style:italic">+ Add "${esc(query.trim())}" as a new item</div>`
    : "";
  box.innerHTML = matchRows + addNewRow;
  box.style.display = matchRows || addNewRow ? "block" : "none";
}
function purLineValue(l) {
  return n(l.qty) * n(l.rate);
}
function purRenderLines() {
  const tb = $("#purLineBody");
  tb.innerHTML = purLines.length
    ? purLines
        .map(
          (l, i) => `<tr>
      <td>${esc(l.desc)}${l.isNew ? ' <span class="pill other">new</span>' : ""}</td>
      <td><input data-purqty="${i}" type="number" step="any" value="${esc(l.qty)}" style="font-size:15px;padding:8px"></td>
      <td><input data-purrate="${i}" type="number" step="any" value="${esc(l.rate)}" style="font-size:15px;padding:8px"></td>
      <td class="num">${inr(purLineValue(l), true)}</td>
      <td><button class="btn link" data-purdel="${i}">×</button></td>
    </tr>`
        )
        .join("")
    : `<tr><td colspan="5" class="muted" style="padding:14px 8px">No lines yet. Search above to add items from stock, or add a new one.</td></tr>`;
  const total = purLines.reduce((a, l) => a + purLineValue(l), 0);
  $("#purLineSummary").textContent = purLines.length
    ? `${purLines.length} line${purLines.length === 1 ? "" : "s"} · total value ₹${inr(total, true)}`
    : "No lines yet.";
}
function purFocusLastQty() {
  requestAnimationFrame(() => {
    const inputs = $$("#purLineBody [data-purqty]");
    const last = inputs[inputs.length - 1];
    if (last) {
      last.focus();
      last.select();
    }
  });
}
function purAddMatchedItem(item) {
  purLines.push({
    item_id: item.id,
    desc: [item.brand, item.description].filter(Boolean).join(" ").trim() || item.description,
    qty: 1,
    rate: n(item.cost) || 0,
    isNew: false,
  });
  $("#purPick").value = "";
  purClosePick();
  purRenderLines();
  purFocusLastQty();
}
function purOpenNewItemForm(desc) {
  $("#purNewCat").innerHTML = CATS.map((c) => `<option>${c}</option>`).join("");
  $("#purNewDesc").value = desc || "";
  const cat = sniffCat(desc || "") || "Other";
  $("#purNewCat").value = cat;
  $("#purNewHsn").value = SETTINGS["hsn_default:" + cat] || "";
  $("#purNewQty").value = "1";
  $("#purNewRate").value = "";
  $("#purNewSale").value = "";
  $("#purNewItemForm").style.display = "block";
  purClosePick();
  $("#purPick").value = "";
  requestAnimationFrame(() => {
    $("#purNewQty").focus();
    $("#purNewQty").select();
  });
}
function purCloseNewItemForm() {
  $("#purNewItemForm").style.display = "none";
}
function purConfirmNewItem() {
  const desc = $("#purNewDesc").value.trim();
  if (!desc) return toast("Description is required", true);
  const qty = n($("#purNewQty").value);
  const rate = n($("#purNewRate").value);
  if (!qty || qty <= 0) return toast("Quantity must be a positive number", true);
  if (rate < 0) return toast("Rate must be zero or more", true);
  const hsn = $("#purNewHsn").value.trim();
  const hsnErr = hsnError(hsn);
  if (hsnErr) return toast(hsnErr, true);
  // Optional — he may not know it yet at the counter when goods arrive
  // (feedback pass, 12 Aug 2026). Left blank, the new item just has no
  // sale price on file, same as one added any other way with the field
  // skipped; the Stock page's "No sale price" filter is what catches it
  // later, not a requirement here.
  const saleRaw = $("#purNewSale").value.trim();
  let sale = null;
  if (saleRaw !== "") {
    sale = n(saleRaw);
    if (sale < 0) return toast("Sale price must be zero or more", true);
  }
  purLines.push({ item_id: null, desc, category: $("#purNewCat").value, hsn: hsn || null, qty, rate, sale, isNew: true });
  purCloseNewItemForm();
  purRenderLines();
  $("#purPick").focus();
}

/* ---- modal open/close (resets both the line-entry and CSV paths) ---- */
function openPurImp() {
  $("#purDate").value = todayISO();
  $("#purImpModal").classList.add("on");
  purLines = [];
  purRenderLines();
  purClosePick();
  purCloseNewItemForm();
  $("#purCsvSection").style.display = "none";
  $("#purCsvToggle").textContent = "Paste CSV instead";
  requestAnimationFrame(() => $("#purPick").focus());
}
function closePurImp() {
  $("#purImpModal").classList.remove("on");
  $("#purVendor").value = "";
  $("#purInvoice").value = "";
  $("#purText").value = "";
  $("#purMap").style.display = "none";
  $("#purPrev").innerHTML = "";
  $("#purGo").style.display = "none";
  purLines = [];
  purRenderLines();
  purClosePick();
  purCloseNewItemForm();
  pur = null;
}
$("#btnPurImport").onclick = openPurImp;
$("#purClose").onclick = closePurImp;
$("#purImpModal").addEventListener("click", (e) => {
  if (e.target.id === "purImpModal") closePurImp();
});

/* ---- line-entry picker: same interaction as #pick on Make a bill ---- */
$("#purPick").addEventListener("input", (e) => {
  purPickList = searchItems(e.target.value);
  purPickIdx = purPickList.length ? 0 : -1;
  purRenderPick(e.target.value);
});
$("#purPick").addEventListener("keydown", (e) => {
  const q = e.target.value;
  const optionCount = purPickList.length + (q.trim() ? 1 : 0);
  if (e.key === "ArrowDown") {
    e.preventDefault();
    purPickIdx = Math.min(purPickIdx + 1, optionCount - 1);
    purRenderPick(q);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    purPickIdx = Math.max(purPickIdx - 1, 0);
    purRenderPick(q);
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (purPickIdx >= 0 && purPickIdx < purPickList.length) purAddMatchedItem(purPickList[purPickIdx]);
    else if (q.trim()) purOpenNewItemForm(q.trim());
  } else if (e.key === "Escape") purClosePick();
});
$("#purPickRes").addEventListener("click", (e) => {
  const d = e.target.closest("[data-pi]");
  if (!d) return;
  const i = +d.dataset.pi;
  if (i < purPickList.length) purAddMatchedItem(purPickList[i]);
  else purOpenNewItemForm($("#purPick").value.trim());
});
document.addEventListener("click", (e) => {
  if (!e.target.closest("#purImpModal .picker")) purClosePick();
});

/* ---- new-item inline form: Enter chains qty -> rate -> confirm ---- */
$("#purNewAdd").onclick = purConfirmNewItem;
$("#purNewCancel").onclick = () => {
  purCloseNewItemForm();
  $("#purPick").focus();
};
$("#purNewCat").addEventListener("change", () => {
  $("#purNewHsn").value = SETTINGS["hsn_default:" + $("#purNewCat").value] || "";
});
$("#purNewItemForm").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  if (e.target.id === "purNewQty") {
    $("#purNewRate").focus();
    $("#purNewRate").select();
  } else if (e.target.id === "purNewRate" || e.target.id === "purNewSale") {
    // Rate confirms directly — sale price is optional and often skipped, so
    // Enter there shouldn't force a stop through a field most lines won't
    // use. If the operator does tab into sale price and fill it, Enter
    // there confirms too, rather than going nowhere.
    purConfirmNewItem();
  }
});

/* ---- accumulated line list: edit qty/rate, remove, Enter -> back to search ---- */
$("#purLineBody").addEventListener("input", (e) => {
  const t = e.target;
  let i;
  if (t.dataset.purqty != null) {
    i = +t.dataset.purqty;
    purLines[i].qty = t.value;
  } else if (t.dataset.purrate != null) {
    i = +t.dataset.purrate;
    purLines[i].rate = t.value;
  } else return;
  // Patch just this row's value cell rather than a full purRenderLines(),
  // which would rebuild every input and steal focus mid-keystroke.
  t.closest("tr").children[3].textContent = inr(purLineValue(purLines[i]), true);
  const total = purLines.reduce((a, l) => a + purLineValue(l), 0);
  $("#purLineSummary").textContent = `${purLines.length} line${purLines.length === 1 ? "" : "s"} · total value ₹${inr(total, true)}`;
});
$("#purLineBody").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.dataset.purqty != null) {
    e.preventDefault();
    $("#purPick").focus();
  }
});
$("#purLineBody").addEventListener("click", (e) => {
  const d = e.target.closest("[data-purdel]");
  if (!d) return;
  purLines.splice(+d.dataset.purdel, 1);
  purRenderLines();
});

/* ---- import (line entry) ---- */
$("#purLineGo").onclick = async () => {
  if (!purLines.length) return toast("Add at least one line first", true);
  const vendor = $("#purVendor").value.trim();
  const invoiceNumber = $("#purInvoice").value.trim();
  if (!vendor) return toast("Vendor name is required", true);
  if (!invoiceNumber) return toast("Purchase invoice number is required", true);
  const rows = purLines.map((l) => ({
    item_id: l.item_id || null,
    description: l.desc,
    category: l.category || null,
    hsn: l.hsn || null,
    qty: n(l.qty),
    rate: n(l.rate),
    // Only ever set on a new-item line (l.sale is undefined for a matched
    // line) — the server also enforces this independently, but the field
    // is never even sent here for a matched item.
    sale: l.sale != null ? l.sale : null,
  }));
  try {
    const { createdCount, rows: applied } = await fetchJSON("/api/purchases/import", {
      method: "POST",
      body: JSON.stringify({ vendor, purchase_date: $("#purDate").value || todayISO(), invoice_number: invoiceNumber, rows }),
    });
    await loadItems();
    closePurImp();
    renderStock();
    toast(`${applied.length} row(s) applied · ${createdCount} new item(s) created`);
    go("stock");
  } catch (err) {
    toast(err.message || "Purchase import failed", true);
  }
};

/* ---- CSV path: collapsed behind "Paste CSV instead", unchanged below ---- */
$("#purCsvToggle").onclick = (e) => {
  e.preventDefault();
  const sec = $("#purCsvSection");
  const show = sec.style.display === "none";
  sec.style.display = show ? "block" : "none";
  $("#purCsvToggle").textContent = show ? "Hide CSV paste" : "Paste CSV instead";
};
$("#purFile").onchange = (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = () => {
    $("#purText").value = r.result;
    purRead(r.result);
  };
  r.readAsText(f);
};
$("#purParse").onclick = () => {
  const t = $("#purText").value.trim();
  if (!t) return toast("Paste CSV rows or choose a file", true);
  purRead(t);
};
$("#purMap").addEventListener("change", (e) => {
  if (e.target.dataset.purmap) {
    pur.map[e.target.dataset.purmap] = +e.target.value;
    purPreview();
  }
});
$("#purPrev").addEventListener("change", (e) => {
  const sel = e.target.closest("[data-purmatch]");
  if (!sel) return;
  const i = +sel.dataset.purmatch;
  if (pur.ready[i]) {
    pur.ready[i].matchId = sel.value;
    purRenderPreview();
  }
});
$("#purGo").onclick = async () => {
  if (!pur || !pur.ready || !pur.ready.length) return toast("Nothing to import", true);
  if (pur.map.desc < 0) return toast("Choose which column holds the particulars", true);
  const vendor = $("#purVendor").value.trim();
  const invoiceNumber = $("#purInvoice").value.trim();
  if (!vendor) return toast("Vendor name is required", true);
  if (!invoiceNumber) return toast("Purchase invoice number is required", true);
  for (const p of pur.ready) {
    const e = hsnError(p.hsn);
    if (e) return toast(`"${p.desc}": ${e}`, true);
  }
  const rows = pur.ready.map((p) => ({ item_id: p.matchId || null, description: p.desc, hsn: p.hsn || null, qty: p.qty, rate: p.rate, gst_rate: p.gst }));
  try {
    const { createdCount, rows: applied } = await fetchJSON("/api/purchases/import", {
      method: "POST",
      body: JSON.stringify({ vendor, purchase_date: $("#purDate").value || todayISO(), invoice_number: invoiceNumber, rows }),
    });
    await loadItems();
    closePurImp();
    renderStock();
    toast(`${applied.length} row(s) applied · ${createdCount} new item(s) created`);
    go("stock");
  } catch (err) {
    toast(err.message || "Purchase import failed", true);
  }
};

/* ============================ finish for the day (sidebar, 14 Aug 2026) ============================ */
// The "Finish for the day" button in the desk sidebar. Sole entry point since Phase 3 retired
// the counter screen (20 Aug 2026); it was added 14 Aug 2026 as the second of two. POST
// /api/day-close/finish, disabled-while-running + "Finishing…", and a boot-time no-polling
// already-done check. The plain-language OUTCOME TEXT still lives in src/lib/dayCloseUI.js
// (emailOutcomeNote()) rather than here — see that file's note on why it was kept after its
// second consumer went away. Server-side finishDay() is the only idempotency guard here; this
// file adds no second one.
function dFmtClock(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
}
function renderDFinishResult(kind, html) {
  const box = $("#dFinishResult");
  if (!box) return;
  box.className = "dfinish-result " + kind;
  box.innerHTML = html;
  box.style.display = "block";
}
function setDFinishDone(dayClose) {
  const btn = $("#dFinishBtn");
  btn.disabled = true;
  btn.textContent = "Finished for today ✓";
  const backupNote = dayClose && dayClose.backup_ok ? "Backup saved." : "Backup could not be saved — mention it to whoever looks after this app.";
  renderDFinishResult("ok", `✓ Finished at ${esc(dFmtClock(dayClose && dayClose.completed_at))}. ${emailOutcomeNote(dayClose)} ${backupNote}`);
}
// Boot-time check only, no polling. A click within this session always gets a fresh,
// authoritative answer from its own response, so a stale unclicked button
// after a page left open across 8pm is harmless.
async function loadDFinishStatus() {
  try {
    const { dayClose } = await fetchJSON("/api/day-close/today");
    if (dayClose && (dayClose.email_ok || dayClose.email_skipped_reason)) setDFinishDone(dayClose);
  } catch (e) {
    /* boot()'s own toast already covers "could not reach the server" */
  }
}
async function finishDayFromSidebar() {
  if (!confirm("Finish the day?\n\nThis saves today's data, and sends an email update if anything happened. Do this once, when the shop is closing.")) return;
  const btn = $("#dFinishBtn");
  btn.disabled = true;
  btn.textContent = "Finishing…";
  renderDFinishResult("pending", "Backing up and checking today's summary — this can take a few seconds…");
  try {
    const result = await fetchJSON("/api/day-close/finish", { method: "POST" });
    if (result.alreadyDone || result.emailOk || result.emailSkippedReason) {
      setDFinishDone(result.dayClose);
      return;
    }
    btn.disabled = false;
    btn.textContent = "Finish for the day";
    renderDFinishResult(
      "warn",
      `⚠ Could not send the summary email (${esc(result.emailError || "unknown error")}). ${result.backupOk ? "Today's data is still backed up." : "The backup did not complete either."} Check the connection and try again.`
    );
  } catch (e) {
    btn.disabled = false;
    btn.textContent = "Finish for the day";
    renderDFinishResult("warn", `⚠ Could not reach the server (${esc(e.message || "unknown error")}). Check the connection and try again.`);
  }
}
$("#dFinishBtn").onclick = finishDayFromSidebar;

/* ============================ build stamp ============================ */
// A running server can silently disagree with the code on disk (Node
// doesn't hot-reload) — see src/buildId.js. /api/health reports both what
// this process loaded at startup and what's true right now; a mismatch
// means the server needs restarting, not the code fixing. Re-checked
// periodically (not just on load) so the banner clears itself once someone
// actually restarts it, with no reload needed.
let lastKnownStale = null;

async function checkBuildStamp() {
  try {
    const h = await fetchJSON("/api/health");
    const stamp = $("#buildStamp");
    if (stamp) stamp.textContent = "build " + (h.buildId || "?");
    const banner = $("#staleBanner");
    if (banner) banner.classList.toggle("on", !!h.stale);

    // Phase 9 rides this SAME request rather than adding a second poll, so the
    // banner and the button it contains can never disagree about whether a
    // restart is possible. Anything other than a real boolean (an older server,
    // a truncated body) reads as "unknown", which hides the button — the safe
    // direction, since a button that refuses is worse than no button.
    RESTART_SUPERVISED = typeof h.supervised === "boolean" ? h.supervised : null;
    renderRestartControls();

    // Restart confirmation (14 Aug 2026 fix): the SAME poll above, not a
    // second one — fires only on the true -> false transition (was stale,
    // now isn't), so it appears right after a real restart and never on an
    // ordinary page load where the server was already current.
    if (lastKnownStale === true && !h.stale) showRestartedBanner(h.buildId);
    lastKnownStale = !!h.stale;
  } catch (e) {
    // Already covered by the "could not reach the server" toast elsewhere.
  }
}

/* ============================ in-app restart (Phase 9) ============================ */
// Node does not hot-reload, so after an update the app has to be stopped and
// started again. The amber banner above has said so since the original build;
// until now it said it to an operator who had no way to act on it. These are
// the controls that close that gap. See src/restart.js for the mechanism: the
// server ends itself with code 0 and scripts/supervisor.js's existing
// child.on("exit") handler brings a new one back.
//
// BOTH BUTTONS — the one in the banner and the one in Setup — call
// requestRestart() and nothing else. Two buttons for one action is how this
// codebase produced the same print-twice incident twice (the project notes'
// parallel-copy note, incidents 3 and 4), and the guard here is structural
// rather than disciplinary: the instant a restart is confirmed the veil covers
// the whole page, so there is no second button left to click.
let RESTART_SUPERVISED = null; // true / false / null = not yet known
let RESTART_PHASE = null; // null | "requesting" | "waiting" | "back"
let RESTART_STARTED_AT = 0;
let restartPollTimer = null;
let restartTickTimer = null;

// Measured on the shop laptop, 30 Aug 2026: a restart is the supervisor's 3s
// respawn delay plus roughly 10.8s of Node boot, requires and migrate() before
// the server answers again — about fourteen seconds. THE SCREEN PROMISES NO
// NUMBER. "Back in a few seconds" would be a lie at fourteen, and a countdown
// that overran would be worse than none at all. These two are the points where
// the wording changes, NOT deadlines: scripts/supervisor.js never gives up
// retrying, so neither does this — it keeps polling either way.
const RESTART_SLOW_MS = 30000;
const RESTART_LATE_MS = 90000;
const RESTART_POLL_MS = 1000;

// slow/late are derived from the clock rather than stored as phases of their
// own, so the veil's wording and the elapsed count can never drift apart.
function restartVeilState() {
  if (!RESTART_PHASE) return null;
  if (RESTART_PHASE === "back") return "back";
  const waited = Date.now() - RESTART_STARTED_AT;
  if (waited >= RESTART_LATE_MS) return "late";
  if (waited >= RESTART_SLOW_MS) return "slow";
  return "waiting";
}

function renderRestartVeil() {
  const veil = $("#restartVeil");
  if (!veil) return;
  const state = restartVeilState();
  if (!state) {
    veil.classList.remove("on", "warn", "done");
    return;
  }
  const waitedS = Math.max(0, Math.round((Date.now() - RESTART_STARTED_AT) / 1000));
  veil.classList.add("on");
  veil.classList.toggle("warn", state === "slow" || state === "late");
  veil.classList.toggle("done", state === "back");
  let title, body, waited;
  if (state === "back") {
    title = "Counter Desk is back";
    body = "You can carry on.";
    waited = "";
  } else if (state === "late") {
    title = "Counter Desk has not come back";
    // The desktop shortcut first, the reboot second. Confirmed present on that
    // Desktop 30 Aug 2026 as "Restart Counter Desk.lnk"; it runs
    // scripts/restartServer.js, which fixes the likeliest cause of a wait this
    // long — a supervisor that is no longer there to respawn anything — and
    // opens no console window while it does. It also leaves this window open,
    // so the poll above sees the new pid and clears this veil by itself. A
    // reboot fixes no more than that and costs him the whole screen.
    body =
      'Go to the desktop and double-click "Restart Counter Desk". If that does not bring it back, switch the laptop off and on again, and ask for help.';
    waited = "Waiting for " + waitedS + " seconds.";
  } else if (state === "slow") {
    title = "This is taking longer than usual";
    body = "It is still coming back. Please keep waiting, and do not close this window.";
    waited = "Waiting for " + waitedS + " seconds.";
  } else {
    title = "Counter Desk is restarting";
    body = "Please wait, and do not close this window. The screen will come back on its own.";
    waited = "";
  }
  $("#restartVeilTitle").textContent = title;
  $("#restartVeilBody").textContent = body;
  $("#restartVeilWaited").textContent = waited;
}

// The banner's sentence changes with what is actually possible, rather than
// telling the operator to do something he cannot. Neither button is rendered
// at all unless the server has said it can restart itself.
function renderRestartControls() {
  const busy = RESTART_PHASE !== null;
  const can = RESTART_SUPERVISED === true;
  const bannerBtn = $("#btnRestartBanner");
  if (bannerBtn) {
    bannerBtn.style.display = can ? "" : "none";
    bannerBtn.disabled = busy;
  }
  const bannerText = $("#staleBannerText");
  if (bannerText) {
    bannerText.textContent = can
      ? "Counter Desk has been updated. Restart it to finish."
      : "Counter Desk has been updated. It needs restarting — ask for help.";
  }
  const setupBtn = $("#btnRestartSetup");
  if (setupBtn) {
    setupBtn.style.display = can ? "" : "none";
    setupBtn.disabled = busy;
  }
  const note = $("#restartNote");
  if (note) {
    note.textContent =
      RESTART_SUPERVISED === false ? "This copy was not started the usual way, so it cannot restart itself." : "";
  }
}

function setRestartPhase(phase) {
  RESTART_PHASE = phase;
  if (!phase) {
    RESTART_STARTED_AT = 0;
    clearInterval(restartPollTimer);
    restartPollTimer = null;
    clearInterval(restartTickTimer);
    restartTickTimer = null;
  } else {
    if (!RESTART_STARTED_AT) RESTART_STARTED_AT = Date.now();
    // Repaints once a second, which is what makes the elapsed line move and
    // lets the wording escalate itself without waiting on a poll answer.
    if (!restartTickTimer) restartTickTimer = setInterval(renderRestartVeil, 1000);
  }
  renderRestartVeil();
  renderRestartControls();
}

// "It restarted" means a DIFFERENT process is answering — the same rule
// scripts/restartServer.js's waitForNewPid() uses, so the screen and the
// deployment tooling can never disagree about what a restart is. Without the
// pid check, an answer from the old process (not dead yet) would read as
// success. Never stops polling: the supervisor never stops retrying.
function pollForRestart(beforePid) {
  clearInterval(restartPollTimer);
  restartPollTimer = setInterval(async () => {
    let h = null;
    try {
      h = await fetchJSON("/api/health");
    } catch (e) {
      return; // still down — this is the expected case for the first seconds
    }
    if (!h || h.ok !== true || h.pid === beforePid) return;
    clearInterval(restartPollTimer);
    restartPollTimer = null;
    setRestartPhase("back");
    // Put the screen right at the moment the veil lifts rather than leaving it
    // to the ordinary timers: the build stamp is stale by definition after a
    // restart, and #printerStatus may be showing a failure from while the
    // server was down (its own tick is every 20s).
    checkBuildStamp();
    refreshPrinterStatus();
    setTimeout(() => setRestartPhase(null), 2200);
  }, RESTART_POLL_MS);
}

async function requestRestart() {
  if (RESTART_PHASE) return;
  // Two things must not be interrupted, and the confirmation below promises
  // that nothing typed or saved is lost — so these guards are what make that
  // sentence true rather than nearly true.
  //
  // A bill save killed mid-flight rolls its transaction back whole, so nothing
  // is corrupted — but the bill is not saved either, and the operator was
  // watching it save. saveBill() disables #btnSave for exactly the length of
  // that round trip and restores it in a finally, so reading `disabled` here
  // cannot get stuck the way a separate flag could. Same reasoning as
  // #btnPrintLast's own in-flight guard.
  const saveBtn = $("#btnSave");
  if (saveBtn && saveBtn.disabled) {
    toast("A bill is still saving. Wait a moment, then restart.", true);
    return;
  }
  // A print job runs up to ~31s server-side and killing it mid-job abandons a
  // real print with no automatic recovery at all. printState is Phase 2c's own
  // recorded state, which is exactly what this needs.
  if (lastSaved && lastSaved.printState === "printing") {
    toast("A bill is still printing. Wait for it to finish, then restart.", true);
    return;
  }
  if (
    !confirm(
      "Restart Counter Desk?\n\nThe screen will be covered while it starts up again, then come back on its own.\n\nNothing you have typed or saved will be lost."
    )
  )
    return;

  let beforePid = null;
  try {
    beforePid = (await fetchJSON("/api/health")).pid;
  } catch (e) {
    toast("Could not reach Counter Desk just now. Try again in a moment.", true);
    return;
  }

  setRestartPhase("requesting");

  // NOT fetchJSON() here, deliberately: it throws the same Error for a refusal
  // and for a dead connection, and those mean opposite things. A 409 means
  // nothing happened at all. A connection failure means the process may have
  // died exactly as it was answering — a success in progress, not a failure —
  // so that case falls through to polling rather than reporting an error.
  let refusal = null;
  try {
    const res = await fetch("/api/ops/restart", { method: "POST", headers: { "Content-Type": "application/json" } });
    if (!res.ok) {
      let body = null;
      try {
        body = await res.json();
      } catch (e) {
        /* no body */
      }
      refusal = (body && body.error) || "Counter Desk could not restart just now. Try again in a moment.";
    }
  } catch (e) {
    /* connection gone — fall through to polling */
  }
  if (refusal) {
    setRestartPhase(null);
    toast(refusal, true);
    return;
  }
  setRestartPhase("waiting");
  pollForRestart(beforePid);
}

$("#btnRestartBanner").onclick = requestRestart;
$("#btnRestartSetup").onclick = requestRestart;

let restartedBannerTimer = null;
// Shows the build id — this is the maintainer's screen.
function showRestartedBanner(buildId) {
  const banner = $("#restartedBanner");
  if (!banner) return;
  banner.textContent = `Counter Desk restarted — now running build ${buildId || "?"}`;
  banner.classList.add("on");
  clearTimeout(restartedBannerTimer);
  restartedBannerTimer = setTimeout(() => banner.classList.remove("on"), 6000);
}

/* ============================ boot ============================ */
(async function boot() {
  const dl = document.createElement("datalist");
  dl.id = "brandList";
  document.body.appendChild(dl);

  $("#saveBadge").textContent = "Loading…";
  try {
    await Promise.all([loadItems(), loadSettings(), loadCounters(), loadPrinters().catch(() => {}), loadOpsStatus().catch(() => {})]);
  } catch (e) {
    toast("Could not reach the server — is it running?", true);
  }

  newDraft();
  bindDraft();
  $("#oDate").value = todayISO();
  renderLines();
  renderStock();
  renderSummary();
  renderSetup();
  renderBills();
  $("#saveBadge").textContent = "Ready";
  checkBuildStamp();
  setInterval(checkBuildStamp, 45000);
  refreshPrinterStatus();
  setInterval(refreshPrinterStatus, 20000);
  setInterval(() => loadOpsStatus().then(renderOpsHealth).catch(() => {}), 120000);
  tryAutoPrint();
  loadDFinishStatus();
})();
