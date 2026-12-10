"use strict";

// Shared business logic used by BOTH the server (via require()) and the
// browser (via a plain <script src="/lib/shared.js"> tag — this file is
// served statically, see server.js). No build step, so this UMD wrapper is
// how one file works in both places without bundling.
//
// inr(), words(), parseCSV(), toCSV(), sniffCat() and totals() are ported
// verbatim from the original single-file prototype (not published) per the Phase 2 build spec
// ("reuse ... don't rewrite"). The only change is totals(): the prototype's
// draft shape (d.type==="TAX", d.gst, d.disc, d.incl) is replaced with field
// names matching the documents/document_lines schema (d.taxed, l.gst_rate,
// d.discount_pct, d.rate_inclusive) so the server can call it directly on
// the same object shape it persists. The arithmetic is unchanged.
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.DeskLib = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function num(v) {
    const x = parseFloat(v);
    return isFinite(x) ? x : 0;
  }

  function inr(v, dec) {
    const neg = v < 0;
    let x = Math.abs(num(v));
    x = dec ? x.toFixed(2) : Math.round(x).toString();
    let [i, d] = x.split(".");
    let last3 = i.slice(-3),
      rest = i.slice(0, -3);
    if (rest) last3 = "," + last3;
    const out = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + last3;
    return (neg ? "-" : "") + out + (d ? "." + d : "");
  }

  function todayISO() {
    const d = new Date();
    return new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
  }

  function dmy(iso) {
    if (!iso) return "";
    const p = String(iso).split("-");
    return p.length === 3 ? p[2] + "-" + p[1] + "-" + p[0] : iso;
  }

  // Phase 9b. Is this string a real calendar date in YYYY-MM-DD?
  //
  // It lives here because the server and the browser both need the same
  // answer, and a second copy of this rule is exactly the defect this codebase
  // has produced seven times. Today the server uses it to validate the date
  // range of the accountant export; the browser loads it with everything else
  // in this file.
  //
  // The shape test alone is not enough and that is the whole reason this is a
  // function: "0000-00-00" and "2026-13-45" are both four digits, two digits,
  // two digits, and "0000-00-00" sorts before every real date, so a screen
  // that accepted it on shape would put it at the top of a list ordered by
  // date. Round-tripping through Date.UTC catches those and 2026-02-30, which
  // Date normalises into 2026-03-02 -- the comparison back against the parts
  // then fails. Date.UTC rather than a local Date, so the answer cannot depend
  // on the machine's time zone.
  function isDueDate(value) {
    if (typeof value !== "string") return false;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const y = Number(value.slice(0, 4));
    const m = Number(value.slice(5, 7));
    const d = Number(value.slice(8, 10));
    const probe = new Date(Date.UTC(y, m - 1, d));
    return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
  }

  const ONES = [
    "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
    "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen",
    "Eighteen", "Nineteen",
  ];
  const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  function w99(x) {
    return x < 20 ? ONES[x] : TENS[Math.floor(x / 10)] + (x % 10 ? " " + ONES[x % 10] : "");
  }
  function words(numVal) {
    let x = Math.round(Math.abs(num(numVal)));
    if (x === 0) return "Zero Only";
    const parts = [];
    const cr = Math.floor(x / 1e7);
    x %= 1e7;
    const lk = Math.floor(x / 1e5);
    x %= 1e5;
    const th = Math.floor(x / 1e3);
    x %= 1e3;
    const hu = Math.floor(x / 100);
    x %= 100;
    if (cr) parts.push(w99(cr) + " Crore");
    if (lk) parts.push(w99(lk) + " Lakh");
    if (th) parts.push(w99(th) + " Thousand");
    if (hu) parts.push(ONES[hu] + " Hundred");
    if (x) parts.push((parts.length ? "and " : "") + w99(x));
    return parts.join(" ") + " Only";
  }

  function parseCSV(text) {
    const rows = [];
    let row = [],
      cell = "",
      q = false;
    text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            cell += '"';
            i++;
          } else q = false;
        } else cell += ch;
      } else {
        if (ch === '"') q = true;
        else if (ch === ",") {
          row.push(cell);
          cell = "";
        } else if (ch === "\n") {
          row.push(cell);
          rows.push(row);
          row = [];
          cell = "";
        } else cell += ch;
      }
    }
    if (cell.length || row.length) {
      row.push(cell);
      rows.push(row);
    }
    return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
  }

  function toCSV(rows) {
    return rows
      .map((r) =>
        r
          .map((c) => {
            const s = String(c == null ? "" : c);
            return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
          })
          .join(",")
      )
      .join("\n");
  }

  // HSN/SAC codes nest: 2-digit chapter, 4-digit heading, 6-digit subheading
  // (internationally standardised), 8-digit tariff item (India-specific) —
  // confirmed with the accountant 10 Aug 2026 (a tyre purchase invoice showed
  // an 8-digit code, 40114020). Only 4/6/8 are valid entry lengths; 2 alone
  // is never a complete code. Returns an error message, or null if hsn is
  // valid or blank (HSN is optional on an item — the seed left it empty).
  function hsnError(hsn) {
    if (hsn == null || String(hsn).trim() === "") return null;
    const s = String(hsn).trim();
    if (!/^\d+$/.test(s)) return "HSN must be numeric — 4, 6 or 8 digits";
    if (s.length !== 4 && s.length !== 6 && s.length !== 8) return "HSN must be 4, 6 or 8 digits";
    return null;
  }

  // Rolls a stored HSN code up to a reporting depth by simple truncation —
  // e.g. 40114020 at depth 4 becomes 4011. Never rounds up to a boundary a
  // shorter code doesn't reach (a 4-digit code asked for at depth 6 comes
  // back unchanged, not padded). The stored code itself is never truncated —
  // only a summary's-eye view of it is.
  function hsnRollup(hsn, depth) {
    const s = String(hsn || "").trim();
    const d = Number(depth) || 4;
    return s.length > d ? s.slice(0, d) : s;
  }

  function sniffCat(text) {
    const t = String(text || "").toLowerCase();
    if (/\b(tube|flap|butyl)\b/.test(t)) return "Tube / Flap";
    if (/\b(batt|exide|amaron|amptek|\d{2,3}\s?ah)\b/.test(t)) return "Battery";
    if (
      /(oil|lube|lubric|grease|coolant|\batf\b|brake fluid|gear\s?oil|\d{1,2}w-?\d{2}|castrol|servo|shell|mobil|\bhp\b|\bgtx\b|\bcrb\b)/.test(
        t
      )
    )
      return "Oil / Lubricant";
    if (
      /(tyre|tire|\br\s?\d{2}\b|\d{2,3}\s?\/\s?\d{2,3}\s?[-r]|\d{1,2}\.\d{2}\s?[-x]\s?\d{2}|mrf|ceat|apollo|eurogrid|eurogrip|\bjk\b|bridgestone|birla)/.test(
        t
      )
    )
      return "Tyre";
    return "";
  }

  // d: { lines:[{qty,rate,gst_rate}], discount_type ('pct'|'amount'), discount_value,
  //      round (bool), taxed (bool), rate_inclusive (bool) }
  // discount_type/discount_value replace the old discount_pct-only shape so a flat
  // rupee discount computes exactly, rather than being converted to a percentage and
  // re-derived (which would reintroduce float drift on the very figure the operator
  // typed to avoid doing that arithmetic by hand). Callers that still only pass
  // discount_pct keep working: discount_type defaults to 'pct' and discount_value
  // falls back to discount_pct.
  function totals(d) {
    let gross = 0;
    const gmap = {};
    (d.lines || []).forEach((l) => {
      gross += num(l.qty) * num(l.rate);
    });
    const discType = d.discount_type === "amount" ? "amount" : "pct";
    const discValue = num(d.discount_value != null ? d.discount_value : d.discount_pct);
    const disc = discType === "amount" ? discValue : (gross * discValue) / 100;
    const afterDisc = gross - disc;
    const f = gross ? afterDisc / gross : 1;
    let taxable = 0,
      tax = 0;
    if (d.taxed) {
      (d.lines || []).forEach((l) => {
        const amt = num(l.qty) * num(l.rate) * f;
        const r = num(l.gst_rate);
        const base = d.rate_inclusive ? amt / (1 + r / 100) : amt;
        const tx = d.rate_inclusive ? amt - base : (amt * r) / 100;
        taxable += base;
        tax += tx;
        gmap[r] = gmap[r] || { taxable: 0, tax: 0 };
        gmap[r].taxable += base;
        gmap[r].tax += tx;
      });
    } else {
      taxable = afterDisc;
    }
    let total = taxable + tax;
    let round_off = 0;
    if (d.round !== false) {
      const r = Math.round(total);
      round_off = r - total;
      total = r;
    }
    return { gross, disc, taxable, tax, total, round_off, gmap };
  }

  // Phase 10. What a document kind is CALLED, wherever a person reads it.
  //
  // This lived only in public/app.js, where both existing CSV exports and the
  // saved-bills list already called it. The accountant workbook is written on
  // the server and needs the same three words, so the choice was a second copy
  // or one shared function -- and the boundary does not forbid merging, which
  // is the test this project settled on in Phase 9b. A second copy would mean
  // the three files reachable from one filter bar could disagree about what a
  // tax invoice is called, which is the shape of incident 5: one export path
  // correct and its sibling quietly wrong.
  //
  // The fallback is deliberately "Estimate" rather than the raw code or an
  // error: the only three kinds documents.kind's CHECK constraint permits are
  // EST, TAX and PROFORMA, and EST is what the counter issues nearly always.
  // Behaviour is identical to the public/app.js function it replaces,
  // including that fallback.
  const DOC_KIND_LABELS = { TAX: "Tax invoice", PROFORMA: "Proforma invoice", EST: "Estimate" };
  function kindLabel(kind) {
    return DOC_KIND_LABELS[kind] || "Estimate";
  }

  const PAYMENT_MODE_LABELS = { cash: "Cash", upi: "UPI", bank: "Bank", card: "Card", finance: "Finance", other: "Other" };
  function paymentModeLabel(mode) {
    if (PAYMENT_MODE_LABELS[mode]) return PAYMENT_MODE_LABELS[mode];
    const s = String(mode || "").trim();
    return s ? s[0].toUpperCase() + s.slice(1) : "Other";
  }

  // Reduces a document's payment rows (as returned by the payments API) to
  // what the printed payment block (build plan section 11 / Phase 3b) needs:
  // total received, balance still due, and the distinct mode(s) used — "Cash
  // + UPI" needs no special "mixed" mode, it's just both labels joined.
  // Cancelled payment rows are excluded (money that changed hands on a void
  // document isn't part of what THIS document collected). Returns null when
  // there is nothing to print — no payment has ever been recorded — so the
  // caller can skip the block entirely rather than print an all-zero row.
  function paymentSummary(payments, total) {
    const live = (payments || []).filter((p) => p.status !== "cancelled");
    if (!live.length) return null;
    const received = live.reduce((a, p) => a + num(p.amount), 0);
    const balance = num(total) - received;
    const modes = [];
    live.forEach((p) => {
      const label = paymentModeLabel(p.mode);
      if (modes.indexOf(label) === -1) modes.push(label);
    });
    return { received, balance, modes: modes.join(" + ") };
  }

  return { num, inr, words, todayISO, dmy, isDueDate, kindLabel, parseCSV, toCSV, sniffCat, totals, paymentSummary, hsnError, hsnRollup };
});
