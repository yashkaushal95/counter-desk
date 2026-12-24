"use strict";
// Opens the built demo in Chrome the way a visitor would, makes three bills
// and the accountant's workbook, and compares the files with what the app
// stored. The files are read with pdftotext and openpyxl, neither of which
// had a part in writing them.
//   needs: Google Chrome, pdftotext (poppler), python3 with openpyxl
//   CHROME=/path/to/chrome and OUT=folder override the defaults
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const puppeteer = require("puppeteer-core");

const OUT = process.env.OUT || fs.mkdtempSync(path.join(os.tmpdir(), "desk-demo-"));
const DIST = path.join(__dirname, "dist");
const PAGE = "file://" + path.join(DIST, "demo", "index.html");
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "pass" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`);
};
const squash = (s) => s.replace(/\s+/g, "");

(async () => {
  const browser = await puppeteer.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chrome" }), headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const requests = [];
  const errors = [];
  page.on("request", (r) => /^https?:|^wss?:/.test(r.url()) && requests.push(r.url()));
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("dialog", (d) => d.accept());
  await page.goto(PAGE);
  await page.waitForFunction(() => document.querySelector("#saveBadge").textContent === "Ready", { timeout: 20000 });

  // Keeps the PDF the page made, and waits for the window that offers it.
  const pdfFrom = async (name) => {
    await page.waitForFunction(() => window.__pdf && document.querySelector(".demobox").parentElement.classList.contains("on"), { timeout: 15000 });
    const data = await page.evaluate(async () => {
      const bytes = Array.from(new Uint8Array(await window.__pdf.arrayBuffer()));
      window.__pdf = null;
      return bytes;
    });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(data));
    await page.click("#demoClose");
    return file;
  };
  await page.evaluate(() => {
    const make = Demo.billPdf;
    Demo.billPdf = async (args) => (window.__pdf = await make(args));
  });
  const click = (sel) => page.evaluate((s) => document.querySelector(s).click(), sel);
  const type = (sel, value) => page.evaluate((s, v) => { const e = document.querySelector(s); e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); }, sel, value);
  const saved = () => page.evaluate(async () => {
    const { document: d, lines, payments } = await fetchJSON(`/api/documents/${lastSaved.id}`);
    return { d, lines, payments, settings: SETTINGS };
  });

  /* 1. the sample tax invoice, part paid in cash and UPI */
  await click("#demoSample");
  await click("#bPayMixedToggle");
  await type("#bPayMixedCash", "5000");
  await type("#bPayMixedUpi", "1000");
  await page.screenshot({ path: path.join(OUT, "invoice.png") });
  await click("#btnSave");
  const bills = [{ name: "tax invoice, split payment", file: await pdfFrom("tax-invoice.pdf"), ...(await saved()) }];

  /* 2. an estimate with a discount, paid in full */
  await page.evaluate(() => { newDraft(); draft.party.name = "Example Cycle Works"; bindDraft(); resetBillPayment(); ITEMS.filter((i) => i.qty >= 2 && i.sale < 1000).slice(0, 3).forEach(addLine); });
  await page.evaluate(() => { draft.disc_type = "amount"; draft.disc = 50; bindDraft(); });
  await click("#bPayUpi");
  await click("#btnSave");
  bills.push({ name: "estimate, discount", file: await pdfFrom("estimate.pdf"), ...(await saved()) });

  /* 3. a long inter-state invoice that runs to a second page, with a name in Hindi */
  await page.evaluate(() => {
    newDraft();
    draft.type = "TAX"; draft.igst = true; draft.note = "Deliver to the back gate.";
    draft.party = { name: "राजेश Transport", addr: "A long address line for the demo, Another Road, Far Side of the Demo City", gstin: "00-DEMO-BUYER-9", phone: "", state: "Other State", state_code: "00" };
    bindDraft(); resetBillPayment();
    ITEMS.filter((i) => i.qty >= 1).slice(0, 26).forEach(addLine);
  });
  await click("#bPayNotPaid");
  await click("#btnSave");
  bills.push({ name: "long inter-state invoice", file: await pdfFrom("long-invoice.pdf"), ...(await saved()) });

  const money = (v) => Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  for (const { name, file, d, lines, payments, settings } of bills) {
    const text = squash(execFileSync("pdftotext", ["-raw", file, "-"], { encoding: "utf8" }));
    const [y, m, day] = d.doc_date.split("-");
    const taxed = d.kind !== "EST";
    const want = {
      "shop name": settings.shop_name, number: d.number, date: `${day}-${m}-${y}`, "amount in words": d.amount_words, total: money(d.total),
      "customer": (d.party_name || "").replace(/[^\x20-\x7e]/g, "").trim(), "sample note": "Not a valid bill or tax invoice",
      ...(taxed && { "shop GSTIN": settings.shop_gstin, "buyer GSTIN": d.party_gstin, taxable: money(d.taxable), "place of supply": d.place_of_supply || "" }),
      ...(taxed && (d.interstate ? { IGST: money(d.igst) } : { CGST: money(d.cgst), SGST: money(d.sgst) })),
      ...(d.note && { note: d.note }),
    };
    lines.forEach((l, i) => {
      want[`line ${i + 1} item`] = l.description;
      want[`line ${i + 1} rate`] = money(l.rate);
      want[`line ${i + 1} amount`] = money(l.qty * l.rate);
      if (taxed) want[`line ${i + 1} HSN`] = l.hsn;
    });
    const paid = payments.reduce((sum, p) => sum + p.amount, 0);
    if (paid && paid < d.total) Object.assign(want, { paid: money(paid), "balance due": money(d.total - paid) });
    const lost = Object.entries(want).filter(([, v]) => !text.includes(squash(String(v))));
    check(`${name}: ${Object.keys(want).length} printed fields read back`, !lost.length, JSON.stringify(lost));
    const info = execFileSync("pdfinfo", [file], { encoding: "utf8" });
    console.log(`      ${/Pages:\s+(\d+)/.exec(info)[1]} page(s), ${/Page size:\s+(.*)/.exec(info)[1].trim()}, ${(fs.statSync(file).size / 1024).toFixed(0)} KB`);
  }

  /* 4. the accountant's workbook against the saved bills */
  const book = await page.evaluate(async () => {
    const res = await fetch("/api/reports/accountant-export.xlsx?from=2000-01-01&to=2100-01-01");
    const bytes = Array.from(new Uint8Array(await res.arrayBuffer()));
    const { documents } = await fetchJSON("/api/documents");
    return { status: res.status, bytes, total: documents.filter((d) => d.status === "live" && d.kind !== "PROFORMA").reduce((s, d) => s + d.total, 0), numbers: documents.map((d) => d.number) };
  });
  const xlsx = path.join(OUT, "accountant.xlsx");
  fs.writeFileSync(xlsx, Buffer.from(book.bytes));
  const sheets = JSON.parse(execFileSync("python3", ["-c", "import json,sys,openpyxl\nb=openpyxl.load_workbook(sys.argv[1])\nprint(json.dumps({s.title:[[str(c) if c is not None else '' for c in r] for r in s.iter_rows(values_only=True)] for s in b}))", xlsx], { encoding: "utf8", maxBuffer: 1e8 }));
  const cells = new Set(Object.values(sheets).flat(2));
  const missing = book.numbers.filter((n) => !cells.has(String(n)));
  check(`workbook: opens, ${Object.keys(sheets).length} sheets, all ${book.numbers.length} bills in it`, book.status === 200 && !missing.length, missing.join(", "));

  /* 5. stock, and what is off */
  const rest = await page.evaluate(async () => {
    const tryIt = async (method, url) => (await fetch(url, { method, body: "{}" })).status;
    return {
      negative: ITEMS.filter((i) => i.qty < 0).length,
      off: await Promise.all([["PUT", "/api/settings"], ["POST", "/api/counters/EST/start"], ["POST", "/api/ops/backup"], ["POST", "/api/ops/restart"], ["POST", "/api/ops/test-email"], ["POST", "/api/ops/weekly-export"], ["POST", "/api/day-close/finish"], ["POST", "/api/health-report/send-now"], ["POST", "/api/documents/x/print"]].map(([m, u]) => tryIt(m, u))),
      outside: await fetch("https://example.com/").then(() => "sent", () => "refused"),
    };
  });
  check("no item has negative stock", rest.negative === 0);
  check("settings, backup, e-mail, restart and printing are refused", rest.off.every((s) => s === 403), rest.off.join(" "));
  check("the page cannot reach the network", rest.outside === "refused" && !requests.length, requests.join(" "));
  check("no script errors", !errors.length, errors.join(" | "));

  /* 6. the landing page */
  await page.goto("file://" + path.join(DIST, "index.html"));
  const landing = await page.evaluate(async () => {
    for (const i of document.images) i.loading = "eager";
    await Promise.allSettled([...document.images].map((i) => i.decode()));
    return {
      broken: [...document.images].filter((i) => !i.naturalWidth).map((i) => i.src),
      links: [...document.links].map((a) => a.getAttribute("href")).filter((h) => !/^https:/.test(h)),
    };
  });
  const dead = landing.links.filter((h) => !fs.existsSync(path.join(DIST, h, h.endsWith("/") ? "index.html" : "")));
  check("landing page: pictures load and its links to the demo work", !landing.broken.length && landing.links.length > 0 && !dead.length && !requests.length, JSON.stringify([landing.broken, dead, requests]));

  await browser.close();
  console.log(`${failed ? `${failed} check(s) failed` : "all checks passed"}; files in ${OUT}`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
