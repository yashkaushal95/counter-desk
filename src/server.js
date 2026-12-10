"use strict";
const path = require("path");
const express = require("express");
const pkg = require("../package.json");
const { db, nowISO } = require("./db");
const { migrate } = require("./migrate");
const { setPrice, PRICE_KINDS } = require("./prices");
const { adjustStock } = require("./stock");
const { createItem, updateItemFields, PLAIN_FIELDS } = require("./items");
const { saveDocument, voidDocument } = require("./billing");
const { financialYear, DOC_KINDS } = require("./documents");
const { recordPayment, paymentsForDocument, balanceForDocument } = require("./payments");
const { ulid } = require("./id");
const shared = require("./lib/shared");
const { checkStock } = require("./stockCheck");
const { computeBuildId, startupBuildId } = require("./buildId");
const platform = require("./platform");
const pdf = require("./pdf");
const { lastEvent, recentEvents } = require("./opsLog");
const { runBackup, backupsDir } = require("./backupOps");
const { runWeeklyExport } = require("./exportOps");
const accountantExport = require("./accountantExport");
const { sendTestEmail, sendHealthReport, healthRecipients, healthReportEnabled, recipients, subjectFor } = require("./mailer");
// Only for GET /api/daily-summary/preview, which renders the nightly email
// without sending it. No cycle: src/dailySummary.js requires db, lib/shared,
// stockCheck, opsLog, localDate and margin, and none of those reaches back here.
const { buildSummary, formatSummaryText } = require("./dailySummary");
const { buildHealthReport, formatHealthText, healthSubject } = require("./healthReport");
const { getDayClose, finishDay, runCatchUp } = require("./dayClose");
const { startScheduler } = require("./scheduler");
const { marginForRange } = require("./margin");
const { restartReadiness, requestExit } = require("./restart");
const {
  listOwed,
  getOwed,
  paymentsForOwed,
  owedTotals,
  createOwed,
  updateOwed,
  recordOwedPayment,
  cancelOwedPayment,
} = require("./owed");
const { hsnError } = shared;

migrate();

// Computed once, at process start — deliberately frozen, so it can go stale
// relative to BUILD_ID_CURRENT below and make that staleness visible. See
// src/buildId.js's own comment for why this exists. startupBuildId()
// memoises that one computation (Phase 8) so this and the nightly health
// report's own staleness line read the SAME frozen value rather than each
// freezing its own — /api/health and that email can never name different
// builds. computeBuildId() below is still called live on every request.
const BUILD_ID = startupBuildId();
console.log(`build ${BUILD_ID}`);

// Also computed once, at process start: scripts/restartServer.js's only
// reliable way to confirm a restart actually swapped in a new process,
// rather than reporting success because *some* server (possibly the old
// one, never actually stopped) answered /api/health (15 Aug 2026 restart-
// tooling hardening — see the project notes).
const PID = process.pid;
const STARTED_AT = nowISO();
// process.ppid: this process's real OS parent. Lets a caller compare the
// serving process's parent against supervisor.pid to tell a healthy
// supervisor+server pair from a supervisor whose child isn't actually the
// one serving — a case the port-only check in scripts/supervisor.js's own
// startup probe cannot see, since that probe only asks "does something
// answer," never "is it parented the way it should be" (15 Aug 2026).
const PPID = process.ppid;

const app = express();
app.use(express.json());

const TABLES = [
  "items",
  "price_history",
  "stock_moves",
  "documents",
  "document_lines",
  "payments",
  "vendor_offers",
  "vendor_offer_lines",
  "settings",
  "counters",
];

function tableCounts() {
  const counts = {};
  for (const t of TABLES) {
    counts[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  }
  return counts;
}

app.get("/api/health", (req, res) => {
  // buildIdCurrent is recomputed on every call, live — never cached — so a
  // process that's been running since before the code on disk changed
  // reports its own staleness, from a single endpoint, with no cooperation
  // needed from whatever's serving the frontend.
  const buildIdCurrent = computeBuildId();
  // `supervised` (Phase 9): can this process end itself and be brought back?
  // The desk screen's own 45-second poll already reads this endpoint, so the
  // stale banner decides whether to offer a Restart button from the SAME
  // request rather than a second one.
  //
  // WRAPPED BECAUSE THIS ENDPOINT IS LOAD-BEARING. scripts/supervisor.js's
  // startup probe and scripts/restartServer.js's pid check both depend on it
  // answering; an exception thrown here would break the restart tooling
  // itself. Nothing added to this route may ever throw, and the fallback is
  // the safe direction -- false means no button is offered and the app keeps
  // running.
  let supervised = false;
  try {
    supervised = restartReadiness().supervised;
  } catch (err) {
    supervised = false;
  }
  res.json({
    ok: true,
    version: pkg.version,
    buildId: BUILD_ID,
    buildIdCurrent,
    stale: buildIdCurrent !== BUILD_ID,
    pid: PID,
    ppid: PPID,
    startedAt: STARTED_AT,
    supervised,
    counts: tableCounts(),
  });
});

/* ============================ settings bootstrap ============================ */
// Shop details as they print on the bill. In this public copy every one of
// them is a placeholder: fill them in from the Setup screen. The bank account
// number is never seeded here at all (build plan section 5.6) — it is entered
// through Setup only.
//
// shop_address is the bill-pad address and stays used by the A5 estimate
// only — that is the shop's long-standing counter document, not a tax
// invoice, and the project notes record keeping it as-is as deliberate.
// shop_registered_address is the GST-certificate address (confirmed against
// the certificate 10 Aug 2026) and is used only by the tax invoice and
// proforma templates. The two addresses are DIFFERENT ON PURPOSE — see
// the project notes before "fixing" this.
//
// hsn_default:<category> (Phase 4) seeds the four categories confirmed with
// the accountant 10 Aug 2026 — 4011 tyres, 8507 batteries, 2710 lubricants.
// Tube / Flap is deliberately left blank: that category spans two distinct
// codes (4013 tubes, 4012 flaps) a single category default cannot resolve,
// so those items carry their own item-level hsn instead (see the bulk-assign
// split in the Stock page). hsn_summary_depth controls how a future HSN-wise
// summary report rolls a stored code up (4 or 6, by truncation) — the
// invoice itself always prints the item's full stored code regardless.
const SETTINGS_DEFAULTS = {
  shop_name: "YOUR SHOP NAME",
  shop_tag: "Tyres · Batteries · Lubricants",
  shop_address: "Shop address, City, PIN (edit in Setup)",
  shop_registered_address: "Registered address as on the GST certificate (edit in Setup)",
  shop_phone: "",
  shop_mobile: "",
  shop_email: "",
  shop_gstin: "YOUR-GSTIN",
  shop_pan: "YOUR-PAN",
  shop_state: "Your state",
  shop_state_code: "00",
  bank_name: "Your bank",
  bank_branch: "Branch name",
  bank_ifsc: "",
  mantra: "",
  show_mantra: "0",
  gst_default: "18",
  "hsn_default:Tyre": "4011",
  "hsn_default:Tube / Flap": "",
  "hsn_default:Battery": "8507",
  "hsn_default:Oil / Lubricant": "2710",
  "hsn_default:Other": "",
  hsn_summary_depth: "4",
  // Phase 5 — chosen from the Setup screen's printer list (platform.listPrinters()),
  // never typed. Blank means "let the OS use its own default printer".
  printer_name: "",
  // Tax invoice / proforma shrink-to-fit floor — how far public/app.js's
  // shrinkToFit() may scale that template down to save a page before it
  // gives up and paginates instead. A5 is half A4's area, so the ~92% floor
  // that suits the estimate (already designed for A5) isn't enough headroom
  // for a template designed at A4. History: 70% (12 Aug 2026) only got a
  // 1-item invoice onto one page; dropped to 55% the same day so 3/5/7 items
  // (measured at 67%/61%/56% respectively) all fit one page too. The live
  // database has since been set to 50% via Setup, and the owner has accepted
  // 7-item invoices at that scale (confirmed 12 Aug 2026) — this default
  // follows that confirmation so a fresh install matches what he actually
  // approved, not the still-provisional 55% a Phase 6 setup would otherwise
  // seed. The A5 estimate is untouched — it keeps its own hardcoded 92%
  // floor regardless of this setting; see preparePrintDOM() in public/app.js.
  invoice_shrink_floor_pct: "50",
  // Phase 6 — backup destination override. Blank means "use
  // platform.defaultBackupDir()" (OneDrive/iCloud-aware auto-detect, see
  // src/platform/). Set by npm run setup step 4, editable afterward from
  // Setup → Backup so a non-technical owner never needs an env var.
  backup_dir: "",
  // Phase 6 — daily summary email (build plan Phase 6 spec, section 5).
  // smtp_app_password is a Gmail APP PASSWORD, never the account password —
  // same "never in the repo, only in settings" treatment as the bank account
  // number (see the project notes). Recipients are three fixed fields, not a list,
  // matching the three-address Setup form; blank ones are simply skipped
  // when sending.
  smtp_sender_email: "",
  smtp_app_password: "",
  email_recipient_1: "",
  email_recipient_2: "",
  email_recipient_3: "",
  // daily | weekly | never — whether the nightly SQLite backup (gzip
  // compressed) rides along as an attachment on the summary email. Default
  // daily: the email is the off-machine copy, and the laptop dying is the
  // failure it protects against. Reducible later if inboxes fill.
  email_attach_backup: "daily",
  // Phase 8 — the nightly health report. A SEPARATE email from the daily
  // summary above, on a SEPARATE recipient list, about whether the laptop
  // and the app are healthy rather than about the business.
  //
  // health_recipient_* is deliberately NOT email_recipient_* and must not
  // be merged with it. The summary email and this report go to different
  // lists on purpose: the report is a nightly list of things to check, meant
  // for whoever maintains the app, not for the person at the counter. See
  // src/mailer.js's healthRecipients() for the other half of the separation.
  // Both lists ship blank and are filled in from Setup.
  //
  // health_report_enabled is "1" or "0" and is a kill switch that needs no
  // deploy: turn it off and the nightly send stops while the daily summary
  // carries on untouched.
  //
  // Every health_flag_* threshold was measured against the live database on
  // 25 Aug 2026 before being chosen — see THRESHOLD_DEFAULTS in
  // src/healthReport.js for what each figure was and why the default sits
  // where it does. They are settings so they can be tuned with a PUT and no
  // code change; src/healthReport.js's threshold() falls back to its own
  // copy of these numbers if a value is ever blank or unparseable.
  health_report_enabled: "1",
  health_recipient_1: "",
  health_recipient_2: "",
  health_recipient_3: "",
  health_flag_discount_pct: "20",
  health_flag_line_qty: "20",
  health_flag_estimate_open_days: "30",
  health_flag_disk_free_gb: "10",
  health_flag_wal_mb: "64",
  health_flag_crash_exits: "3",
};
(function bootstrapSettings() {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)"
  );
  const tx = db.transaction((defaults) => {
    for (const [k, v] of Object.entries(defaults)) insert.run(k, v);
  });
  tx(SETTINGS_DEFAULTS);
})();

/* ============================ helpers ============================ */
function sendError(res, status, message) {
  res.status(status).json({ error: message });
}

/* ============================ items ============================ */
app.get("/api/items", (req, res) => {
  let items = db.prepare("SELECT * FROM items ORDER BY description").all();
  if (!req.query.include_archived) {
    items = items.filter((i) => !i.archived);
  }
  res.json({ items });
});

app.get("/api/items/:id", (req, res) => {
  const item = db.prepare("SELECT * FROM items WHERE id = ?").get(req.params.id);
  if (!item) return sendError(res, 404, "item not found");
  res.json({ item });
});

app.post("/api/items", (req, res) => {
  try {
    const item = createItem(req.body || {});
    res.status(201).json({ item });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

app.patch("/api/items/:id", (req, res) => {
  const body = req.body || {};
  const blocked = Object.keys(body).filter((k) => !PLAIN_FIELDS.includes(k));
  if (blocked.length) {
    return sendError(
      res,
      400,
      `field(s) ${blocked.join(", ")} must be changed via /price or /stock, not a plain update`
    );
  }
  try {
    const item = updateItemFields(req.params.id, body);
    if (!item) return sendError(res, 404, "item not found");
    res.json({ item });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

app.post("/api/items/:id/price", (req, res) => {
  const { kind, value, reason } = req.body || {};
  if (!PRICE_KINDS.has(kind)) return sendError(res, 400, `kind must be one of ${[...PRICE_KINDS].join(", ")}`);
  if (value === undefined || value === null || isNaN(Number(value))) return sendError(res, 400, "value is required");
  try {
    const result = setPrice(req.params.id, kind, Number(value), "manual", reason || null);
    res.json({ result });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

// Full change list for one item/kind, oldest first — feeds the stock table's
// history drawer (chevron beside the sale price) and its sparkline.
app.get("/api/items/:id/price-history", (req, res) => {
  const kind = req.query.kind || "sale";
  if (!PRICE_KINDS.has(kind)) return sendError(res, 400, `kind must be one of ${[...PRICE_KINDS].join(", ")}`);
  const item = db.prepare("SELECT * FROM items WHERE id = ?").get(req.params.id);
  if (!item) return sendError(res, 404, "item not found");
  const history = db
    .prepare("SELECT * FROM price_history WHERE item_id = ? AND kind = ? ORDER BY id ASC")
    .all(req.params.id, kind);
  res.json({ item, kind, history });
});

// Manual stock moves only — never 'sale' or 'sale_cancel', which are
// reserved for the document save/cancel flow in src/billing.js.
const MANUAL_STOCK_KINDS = new Set(["adjust", "damage", "writeoff", "personal_use", "correction"]);
app.post("/api/items/:id/stock", (req, res) => {
  const { delta, kind, note } = req.body || {};
  if (!MANUAL_STOCK_KINDS.has(kind)) {
    return sendError(res, 400, `kind must be one of ${[...MANUAL_STOCK_KINDS].join(", ")}`);
  }
  if (delta === undefined || delta === null || isNaN(Number(delta)) || Number(delta) === 0) {
    return sendError(res, 400, "delta is required and must be a non-zero number");
  }
  try {
    const balanceAfter = adjustStock(req.params.id, Number(delta), kind, { note: note || null });
    res.json({ balanceAfter });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

// Bulk import — rows already parsed and column-mapped client-side (reusing
// parseCSV()/the import modal's mapping UI), one createItem() per row inside
// one outer transaction so a bad row fails the whole import rather than
// leaving a partial one on the shop's stock list.
app.post("/api/items/import", (req, res) => {
  const rows = Array.isArray((req.body || {}).rows) ? req.body.rows : [];
  if (!rows.length) return sendError(res, 400, "rows is required and must be non-empty");
  try {
    const runImport = db.transaction((rows) => {
      let created = 0,
        skipped = 0;
      for (const r of rows) {
        if (!r.desc || !String(r.desc).trim()) {
          skipped++;
          continue;
        }
        createItem({
          description: r.desc,
          brand: r.brand || null,
          category: r.cat || shared.sniffCat([r.cat, r.desc, r.brand].join(" ")) || "Other",
          hsn: r.hsn || null,
          gst_rate: r.gst != null && r.gst !== "" ? Number(r.gst) : undefined,
          cost: r.cost != null && r.cost !== "" ? Number(r.cost) : null,
          sale: r.rate != null && r.rate !== "" ? Number(r.rate) : null,
          qty: r.qty != null && r.qty !== "" ? Number(r.qty) : 0,
          purchase_year: r.since || null,
          source_sheet: "csv-import",
          price_reason: "csv import",
        });
        created++;
      }
      return { created, skipped };
    });
    const result = runImport(rows);
    res.status(201).json(result);
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

// Purchase batch import (feedback pass, 11 Aug 2026; rebuilt as line entry
// 12 Aug 2026 — the operator receives a paper vendor invoice, not a CSV, so
// the modal's default path is now the same search-and-pick flow as billing,
// one line at a time; CSV is kept as a secondary path behind "Paste CSV
// instead"). One vendor/date/invoice number applies to the whole batch;
// every row arrives here already resolved client-side — either matched to
// an existing item (picked from the same picker used to bill) or a
// confirmed new item (line-entry's inline form, or a CSV row's match
// column) — nothing here does its own matching. For every row: stock moves
// through
// adjustStock() with kind 'purchase' (never 'sale'/'sale_cancel', so the
// single-writer/history invariants in the project notes hold), cost moves through
// setPrice() with source 'purchase'; sale price is never touched — that
// stays a human decision made later in Stock. New items are created via
// createItem() but deliberately without its own cost/qty fields, so both
// go through the same adjustStock()/setPrice() calls as a matched row —
// one code path for "matched" and "new", not two.
app.post("/api/purchases/import", (req, res) => {
  const body = req.body || {};
  const vendor = String(body.vendor || "").trim();
  const invoiceNumber = String(body.invoice_number || "").trim();
  const purchaseDate = body.purchase_date || shared.todayISO();
  const rows = Array.isArray(body.rows) ? body.rows : [];

  if (!vendor) return sendError(res, 400, "vendor name is required");
  if (!invoiceNumber) return sendError(res, 400, "purchase invoice number is required");
  if (!rows.length) return sendError(res, 400, "rows is required and must be non-empty");

  const note = `purchase — ${vendor}, invoice ${invoiceNumber}, ${purchaseDate}`;
  const reason = `purchase — ${vendor}, invoice ${invoiceNumber}`;

  try {
    const runImport = db.transaction((rows) => {
      const created = [];
      const applied = [];
      for (const r of rows) {
        const desc = String(r.description || "").trim();
        if (!desc) throw new Error("every row needs a description");
        const qty = Number(r.qty);
        const rate = Number(r.rate);
        if (!isFinite(qty) || qty <= 0) throw new Error(`row "${desc}": quantity must be a positive number`);
        if (!isFinite(rate) || rate < 0) throw new Error(`row "${desc}": rate must be a non-negative number`);
        const hsn = r.hsn ? String(r.hsn).trim() : null;
        const hsnErr = hsnError(hsn);
        if (hsnErr) throw new Error(`row "${desc}": ${hsnErr}`);
        // Optional, new-item rows only (feedback pass, 12 Aug 2026) — a
        // purchase-created item otherwise has no sale price at all and
        // can't be billed properly. Validated here regardless of whether
        // the row turns out to match an existing item, but only ever
        // applied below when wasCreated is true — "never touch sale price"
        // for a matched line is enforced server-side, not just left as a
        // client-side convention the UI happens to follow.
        let saleValue = null;
        if (r.sale != null && r.sale !== "") {
          saleValue = Number(r.sale);
          if (!isFinite(saleValue) || saleValue < 0) throw new Error(`row "${desc}": sale price must be a non-negative number`);
        }
        const gstRate =
          r.gst_rate != null && r.gst_rate !== ""
            ? Number(r.gst_rate)
            : Number((db.prepare("SELECT value FROM settings WHERE key = 'gst_default'").get() || {}).value) || 18;

        let itemId = r.item_id || null;
        let wasCreated = false;
        if (itemId) {
          const exists = db.prepare("SELECT id FROM items WHERE id = ?").get(itemId);
          if (!exists) throw new Error(`row "${desc}": matched item no longer exists`);
        } else {
          // The line-entry UI (public/app.js's purOpenNewItemForm()) already
          // shows the operator a sniffCat()-prefilled, editable category —
          // send that, not a server-side re-guess. The CSV path never sends
          // category, so the sniff fallback still covers it.
          const item = createItem({
            description: desc,
            category: r.category || shared.sniffCat(desc) || "Other",
            hsn,
            gst_rate: gstRate,
            source_sheet: "purchase-import",
          });
          itemId = item.id;
          wasCreated = true;
          created.push({ item_id: itemId, description: desc });
        }

        adjustStock(itemId, qty, "purchase", { note });
        setPrice(itemId, "cost", rate, "purchase", reason);
        if (wasCreated && saleValue != null) {
          setPrice(itemId, "sale", saleValue, "purchase", reason);
        }
        applied.push({ item_id: itemId, description: desc, qty, rate, created: wasCreated });
      }
      return { created, applied };
    });
    const result = runImport(rows);
    res.status(201).json({ createdCount: result.created.length, rows: result.applied });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

// Bulk sale-price revision — the markdown-pass tool from build plan section
// 6. Deliberately re-derives "already has a manual revision" server-side
// (COUNT of kind='sale' price_history rows > 1) rather than trusting the
// item_ids the client sends, since the client's revised_handling choice must
// be enforced by the same code path that enforces every other price write.
// Every affected row lands under one batch_id so the whole action can be
// undone as a unit (see /api/price-history/batches/:batchId/undo below).
app.post("/api/items/bulk-price-revision", (req, res) => {
  const body = req.body || {};
  const itemIds = Array.isArray(body.item_ids) ? body.item_ids : [];
  const mode = body.mode;
  const value = Number(body.value);
  const revisedHandling = body.revised_handling;
  const reason = String(body.reason || "").trim();

  if (!itemIds.length) return sendError(res, 400, "item_ids is required and must be non-empty");
  if (mode !== "percent" && mode !== "flat") return sendError(res, 400, "mode must be percent or flat");
  if (!isFinite(value) || value === 0) return sendError(res, 400, "value must be a non-zero number");
  if (revisedHandling !== "skip" && revisedHandling !== "relative") {
    return sendError(res, 400, "revised_handling must be skip or relative");
  }
  if (!reason) return sendError(res, 400, "reason is required for a bulk revision");

  try {
    const batchId = ulid();
    const itemStmt = db.prepare("SELECT id, description, sale FROM items WHERE id = ?");
    const revisionCountStmt = db.prepare(
      "SELECT COUNT(*) AS n FROM price_history WHERE item_id = ? AND kind = 'sale'"
    );
    const applied = [];
    const skipped = [];

    const run = db.transaction(() => {
      for (const id of itemIds) {
        const item = itemStmt.get(id);
        if (!item) {
          skipped.push({ item_id: id, reason: "item not found" });
          continue;
        }
        const revisions = Math.max(0, revisionCountStmt.get(id).n - 1);
        if (revisions > 0 && revisedHandling === "skip") {
          skipped.push({ item_id: id, description: item.description, reason: "already has a manual revision" });
          continue;
        }
        if (item.sale == null) {
          skipped.push({ item_id: id, description: item.description, reason: "no sale price set" });
          continue;
        }
        let newSale = mode === "percent" ? item.sale * (1 + value / 100) : item.sale + value;
        newSale = Math.round(newSale * 100) / 100;
        if (newSale < 0) {
          skipped.push({ item_id: id, description: item.description, reason: "would go negative" });
          continue;
        }
        setPrice(id, "sale", newSale, "bulk-revision", reason, batchId);
        applied.push({ item_id: id, description: item.description, old: item.sale, new: newSale });
      }
    });
    run();

    res.status(201).json({ batchId, applied, skipped });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

// Bulk HSN assignment — the Stock page's "filter, select, set HSN on all
// selected in one action" tool (Phase 4 follow-up, 10 Aug 2026), for cases a
// single category default can't resolve (e.g. Tube / Flap spanning 4012 and
// 4013). Goes through updateItemFields() like any other plain-field write,
// so the same 4/6/8-digit validation applies and history isn't a concern —
// hsn isn't a tracked column. blank/"" is allowed, so a bulk action can also
// be used to clear a mistaken assignment.
app.post("/api/items/bulk-hsn", (req, res) => {
  const body = req.body || {};
  const itemIds = Array.isArray(body.item_ids) ? body.item_ids : [];
  const hsn = body.hsn === undefined ? null : body.hsn;

  if (!itemIds.length) return sendError(res, 400, "item_ids is required and must be non-empty");
  const hsnErr = hsnError(hsn);
  if (hsnErr) return sendError(res, 400, hsnErr);

  try {
    const applied = [];
    const skipped = [];
    const run = db.transaction(() => {
      for (const id of itemIds) {
        const item = updateItemFields(id, { hsn });
        if (!item) {
          skipped.push({ item_id: id, reason: "item not found" });
          continue;
        }
        applied.push({ item_id: id, description: item.description, hsn: item.hsn });
      }
    });
    run();
    res.status(201).json({ applied, skipped });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

// Reverses one bulk revision by writing a new price_history row per affected
// item, back to its old_value — never edits or deletes the original rows,
// same "correct by adding, not rewriting" shape as cancelDocument(). Skips
// (rather than clobbers) any item whose price has moved again since the
// bulk revision, so a later manual edit is never silently overwritten.
app.post("/api/price-history/batches/:batchId/undo", (req, res) => {
  const batchId = req.params.batchId;
  try {
    const rows = db
      .prepare("SELECT * FROM price_history WHERE batch_id = ? AND kind = 'sale' ORDER BY id ASC")
      .all(batchId);
    if (!rows.length) return sendError(res, 404, "batch not found");

    const itemStmt = db.prepare("SELECT id, description, sale FROM items WHERE id = ?");
    const reversed = [];
    const skipped = [];

    const run = db.transaction(() => {
      for (const row of rows) {
        const item = itemStmt.get(row.item_id);
        if (!item) {
          skipped.push({ item_id: row.item_id, reason: "item no longer exists" });
          continue;
        }
        if (Math.abs(Number(item.sale) - Number(row.new_value)) > 0.005) {
          skipped.push({ item_id: row.item_id, description: item.description, reason: "price changed again since the bulk revision" });
          continue;
        }
        setPrice(row.item_id, "sale", row.old_value, "bulk-revision-undo", `undo of bulk revision ${batchId}`);
        reversed.push({ item_id: row.item_id, description: item.description, from: row.new_value, to: row.old_value });
      }
    });
    run();

    res.json({ batchId, reversed, skipped });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

/* ============================ reports ============================ */
// Per-item sale price movement since each item's first-ever price_history
// row (its "seed" baseline — literally the seed import for seeded stock,
// or the first manual price set for anything added later). Powers the price
// movement report, the bulk-revision item picker/preview and the stock
// table's "still at MRP" filter's revision-count logic.
app.get("/api/reports/price-movement", (req, res) => {
  const rows = db
    .prepare(
      `SELECT i.id, i.description, i.brand, i.category, i.sale AS current_sale, i.mrp,
              seed.new_value AS seed_sale,
              last.new_value AS last_value, last.changed_at AS last_changed_at,
              COALESCE(cnt.n, 0) AS sale_rows
       FROM items i
       LEFT JOIN price_history seed
         ON seed.id = (SELECT MIN(id) FROM price_history WHERE item_id = i.id AND kind = 'sale')
       LEFT JOIN price_history last
         ON last.id = (SELECT MAX(id) FROM price_history WHERE item_id = i.id AND kind = 'sale')
       LEFT JOIN (
         SELECT item_id, COUNT(*) AS n FROM price_history WHERE kind = 'sale' GROUP BY item_id
       ) cnt ON cnt.item_id = i.id
       WHERE i.archived = 0`
    )
    .all();

  const now = Date.now();
  const items = rows.map((r) => {
    const revisions = Math.max(0, r.sale_rows - 1);
    const changeRupees = r.seed_sale != null && r.current_sale != null ? r.current_sale - r.seed_sale : null;
    const changePct = r.seed_sale ? (changeRupees / r.seed_sale) * 100 : null;
    const daysSince = r.last_changed_at ? Math.floor((now - new Date(r.last_changed_at).getTime()) / 86400000) : null;
    const stillAtMrp = r.mrp != null && r.current_sale != null && Math.abs(r.current_sale - r.mrp) < 0.005;
    return {
      id: r.id,
      description: r.description,
      brand: r.brand,
      category: r.category,
      seed_sale: r.seed_sale,
      current_sale: r.current_sale,
      mrp: r.mrp,
      change_rupees: changeRupees,
      change_pct: changePct,
      revisions,
      last_changed_at: r.last_changed_at,
      days_since_last_revision: daysSince,
      still_at_mrp: stillAtMrp,
    };
  });
  res.json({ items });
});

// Realised margin on goods sold, from src/margin.js — the ONE computation,
// shared with the daily summary email and (Phase 5 step 3) the Summary tab.
// Nothing here recomputes it. If this arithmetic ever appears twice in this
// repository, one of the copies is wrong.
//
// Until 23 Aug 2026 this handler ran its own SQL and used SUM(dl.amount) as
// revenue. That is qty x rate: PRE-discount, and GST-inclusive on a tax
// invoice, neither of which cost_at_sale carries. Measured against real
// data it overstated revenue by a few per cent and margin by more than two
// percentage points. The on-screen caveat admitted the discount and was
// silent on the tax.
//
// The `categories` key and its category/units/revenue/cost fields are
// deliberately unchanged, so public/app.js's renderRealisedMargin() keeps
// working with no client change at all — the numbers in them are simply now
// correct. `totals`, `unmeasured`, `estimates` and `reconciled` are new and
// no current caller reads them.
//
// from/to stay inclusive local calendar dates. The basis moves from
// documents.doc_date to the local date of created_at, which is what
// src/dailySummary.js has always used. The two have never differed on any
// document ever written (0 of 72, checked 23 Aug 2026), so no figure on this
// screen changes because of it — having ONE basis is what stops this report
// and the email drifting apart later.
app.get("/api/reports/realised-margin", (req, res) => {
  const { from = "", to = "" } = req.query;
  const m = marginForRange(from, to);
  res.json({
    categories: m.byCategory,
    totals: {
      documents: m.documents,
      units: m.units,
      revenue: m.revenue,
      cost: m.cost,
      margin: m.margin,
      marginPct: m.marginPct,
    },
    unmeasured: m.unmeasured,
    estimates: m.estimates,
    reconciled: m.reconciled,
  });
});

// Surfaces the invariant scripts/check-stock.js checks from the command
// line — every item's qty must equal the sum of its own stock_moves — on
// the Summary page too, so a ledger mismatch is visible without anyone
// running a query (build-log.md, 11 Aug 2026: this exact class of bug went
// unnoticed until a manual audit found it).
app.get("/api/reports/stock-ledger", (req, res) => {
  res.json(checkStock());
});

// Line-level export for the Saved Bills page (feedback pass, 11 Aug 2026) —
// a first cut of the accountant export, alongside the document-level
// CSV already built client-side from GET /api/documents' full row set. Same
// kind/q/from/to filters as GET /api/documents below, so both exports cover
// exactly the same date range from the same screen. `status` isn't in the
// column list the owner asked for, but is included anyway: without it,
// lines from a cancelled document (stock already put back) would look
// indistinguishable from a live sale in a report meant to replace the bill
// books — the document-level export already carries status for the same
// reason.
app.get("/api/reports/document-lines", (req, res) => {
  const { kind = "", q = "", from = "", to = "" } = req.query;
  let sql = `SELECT d.number AS doc_number, d.doc_date, d.kind, d.party_name, d.status,
                    dl.line_no, dl.description, dl.hsn, dl.qty, dl.unit, dl.rate, dl.gst_rate, dl.amount
             FROM document_lines dl
             JOIN documents d ON d.id = dl.document_id
             WHERE 1 = 1`;
  const params = [];
  if (kind) {
    sql += " AND d.kind = ?";
    params.push(kind);
  }
  if (from) {
    sql += " AND d.doc_date >= ?";
    params.push(from);
  }
  if (to) {
    sql += " AND d.doc_date <= ?";
    params.push(to);
  }
  sql += " ORDER BY d.created_at DESC, dl.line_no ASC";
  let lines = db.prepare(sql).all(...params);
  if (q) {
    const ql = q.trim().toLowerCase();
    lines = lines.filter((l) => `${l.doc_number} ${l.party_name || ""}`.toLowerCase().includes(ql));
  }
  res.json({ lines });
});

// The accountant export (Phase 10) — one .xlsx workbook, three sheets, over
// the date range chosen on the Saved Bills tab. src/accountantExport.js owns
// its shape; these two routes own nothing but the filters and the response.
//
// TWO routes for one feature, deliberately. The .xlsx route returns a
// spreadsheet, which is awkward to check from a terminal and impossible to
// check from a curl one-liner. The preview route returns the same build's
// counts and totals as JSON, sends no file, and requires no spreadsheet
// library at all — so it verifies a deploy of this phase the way
// /api/health-report/preview verified Phase 8's. /api/health cannot: its
// `counts` is a fixed ten-table list, this phase adds no table, seeds no
// settings key and applies no migration, so nothing already on that endpoint
// can move because of it.
//
// The preview's `bills` and `lines`, called with NO filters, must equal
// /api/health's counts.documents and counts.document_lines exactly — two
// endpoints computing the same two figures by different routes. That is the
// deploy check, and it deliberately needs no number predicted in advance.
function accountantFilters(req) {
  const { kind = "", q = "", from = "", to = "" } = req.query;
  // Written as sentences with no error code, because anything thrown or sent
  // from here can reach a person (the Phase 4 rule). The Saved Bills date
  // boxes are native date inputs and cannot produce these, so in practice
  // these answer a hand-typed URL.
  if (from && !shared.isDueDate(from)) return { error: "The 'from' date needs to look like 2026-08-01." };
  if (to && !shared.isDueDate(to)) return { error: "The 'to' date needs to look like 2026-08-31." };
  if (from && to && from > to) return { error: "The 'from' date is after the 'to' date, so there is nothing in between." };
  if (kind && !CREATABLE_KINDS.has(kind)) return { error: "That is not a kind of document this app makes." };
  return { filters: { kind, q, from, to } };
}

app.get("/api/reports/accountant-export/preview", (req, res) => {
  const f = accountantFilters(req);
  if (f.error) return sendError(res, 400, f.error);
  const data = accountantExport.buildExport(f.filters);
  res.json({
    range: data.range,
    describes: accountantExport.rangeSentence(data.range, data.counts),
    counts: data.counts,
    sheets: { Bills: data.counts.bills, Lines: data.counts.lines, Summary: data.summary.length, SummaryByHsn: data.hsn.length },
    totals: data.totals,
    reconciled: data.reconciled,
    unreconciled: data.unreconciled,
    filename: accountantExport.filenameFor(data.range),
  });
});

app.get("/api/reports/accountant-export.xlsx", async (req, res) => {
  const f = accountantFilters(req);
  if (f.error) return sendError(res, 400, f.error);
  // exceljs is required HERE rather than at the top of this file on purpose.
  // It is a large library and every top-level require is paid on every boot;
  // a restart on the shop laptop already takes about eleven seconds before
  // app.listen(), against restartServer.js's 30-second health timeout, and
  // this endpoint runs perhaps once a month. scripts/seed.js is the only
  // other caller and it is not part of the server.
  let ExcelJS;
  try {
    ExcelJS = require("exceljs");
  } catch (err) {
    return sendError(res, 500, "The spreadsheet library is not installed on this machine, so the Excel file cannot be made. The two CSV buttons still work.");
  }
  try {
    // Built completely before a single byte is written, so a failure arrives
    // as a clean JSON error the screen can show, rather than as a truncated
    // workbook that Excel refuses to open under a 200.
    const data = accountantExport.buildExport(f.filters);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${accountantExport.filenameFor(data.range)}"`);
    await accountantExport.writeWorkbook(data, res, ExcelJS);
  } catch (err) {
    if (res.headersSent) return res.end();
    sendError(res, 500, err.message || "Could not build the accountant file");
  }
});

// Outstanding balances (plan section 11) — party, document, date, total,
// received, balance and days outstanding for every live document that still
// has money owed on it. Cancelled documents are excluded: a void document
// carries no balance regardless of what its (flagged, not deleted) payments
// say. Sorting is left to the client — the row count here is shop-scale, not
// report-scale.
app.get("/api/reports/outstanding-balances", (req, res) => {
  const rows = db
    .prepare(
      `SELECT d.id, d.kind, d.number, d.doc_date, d.party_name, d.total,
              COALESCE((SELECT SUM(amount) FROM payments WHERE document_id = d.id AND status = 'live'), 0) AS received
       FROM documents d
       WHERE d.status = 'live'`
    )
    .all();
  const today = shared.todayISO();
  const TOLERANCE = 0.01;
  const balances = rows
    .map((r) => ({
      ...r,
      balance: r.total - r.received,
      days_outstanding: Math.max(0, Math.round((new Date(today) - new Date(r.doc_date)) / 86400000)),
    }))
    .filter((r) => r.balance > TOLERANCE);
  res.json({ balances });
});

/* ============================ ops — backup / email / export (Phase 6) ============================ */
// "Make failure visible" (build plan Phase 6 spec, section 6) — the Summary
// page reads this rather than trusting silence. staleBackup mirrors the
// spec's own 36-hour threshold literally: a backup older than that (or none
// at all) is a visible warning, not a log line nobody opens.
const BACKUP_STALE_HOURS = 36;
app.get("/api/ops/status", (req, res) => {
  const backupSuccess = lastEvent("backup", "success");
  const backupAttempt = lastEvent("backup");
  const emailSuccess = lastEvent("email", "success");
  const emailAttempt = lastEvent("email");
  const exportSuccess = lastEvent("weekly_export", "success");
  const exportAttempt = lastEvent("weekly_export");

  const backupAgeHours = backupSuccess ? (Date.now() - new Date(backupSuccess.at).getTime()) / 3600000 : null;

  res.json({
    backup: {
      dir: backupsDir(),
      lastSuccess: backupSuccess,
      lastAttempt: backupAttempt,
      staleHours: BACKUP_STALE_HOURS,
      stale: backupAgeHours == null || backupAgeHours > BACKUP_STALE_HOURS,
      recent: recentEvents("backup", 10),
    },
    email: {
      lastSuccess: emailSuccess,
      lastAttempt: emailAttempt,
      failed: !!emailAttempt && emailAttempt.status === "error",
      recent: recentEvents("email", 10),
    },
    weeklyExport: {
      lastSuccess: exportSuccess,
      lastAttempt: exportAttempt,
      recent: recentEvents("weekly_export", 10),
    },
  });
});

// Manual "run it now" — used by the Summary/Setup pages so the owner can
// force a backup or export without waiting for 19:30, and by
// scripts/setup.js's own smoke test.
app.post("/api/ops/backup", async (req, res) => {
  const result = await runBackup();
  if (!result.ok) return sendError(res, 500, result.error);
  res.json(result);
});

app.post("/api/ops/weekly-export", async (req, res) => {
  const result = await runWeeklyExport();
  if (!result.ok) return sendError(res, 500, result.error);
  res.json(result);
});

// Setup screen's "Send test email now" — a plain test message, not a
// simulated daily summary, so it works even with zero billing data.
app.post("/api/ops/test-email", async (req, res) => {
  try {
    await sendTestEmail();
    res.json({ ok: true });
  } catch (err) {
    sendError(res, 400, err.message || "could not send test email");
  }
});

/* ============================ in-app restart (Phase 9) ============================ */
// Node does not hot-reload: everything under src/ is require()d once and frozen
// at whatever it was when this process started, so after an update the app has
// to be stopped and started again. Until now the only ways to do that were a
// desktop shortcut and a command line, while the desk screen displayed a banner
// telling the operator to do a thing he had no way to do. These two routes are
// what that banner's button calls. See src/restart.js for the mechanism and why
// it is the one chosen.
//
// GET reports; POST acts. The GET is also this phase's deploy proof: /api/health's
// `counts` is a fixed ten-table list and cannot see a new route, exactly as
// Phase 8's /api/health-report/preview was its proof. (/api/health's new
// `supervised` field is a second, independent proof from the same request.)
app.get("/api/ops/restart-status", (req, res) => {
  res.json(restartReadiness());
});

// Ends this process so scripts/supervisor.js's existing child.on("exit") handler
// brings a new one up. REFUSES unless it can first prove it is supervised: if
// nothing is watching, exiting would leave the shop laptop serving nothing until
// somebody reboots it. `reason` is operator-facing text -- fetchJSON() throws it
// and the desk screen renders it verbatim.
//
// 409 rather than 400: the request is well-formed, the process is simply not in
// a state where it can be honoured. The desk screen tells the two apart, because
// a NETWORK failure on this call is not a refusal -- the process may have died
// exactly as the response was being written -- while a 409 body means nothing
// happened at all.
app.post("/api/ops/restart", (req, res) => {
  const readiness = restartReadiness();
  if (!readiness.supervised) return sendError(res, 409, readiness.reason);
  // Respond FIRST. requestExit() waits for this response to reach the socket
  // before ending the process, and ends it regardless if the client aborts.
  res.json({ ok: true, pid: readiness.pid, supervisorPid: readiness.supervisorPid });
  requestExit(res);
});

/* ============================ day close (Finish for the day) ============================ */
// The desk sidebar's once-a-day close-out — the 20:00 scheduled email never
// reports anything after 20:00, so the operator closes out for real at
// the end of the day (backup, plus a summary email if there's anything new
// to say) instead. See src/dayClose.js for the shared orchestration/
// idempotency and migrations/009_day_close.sql + 010 for why a dedicated
// table exists.
app.get("/api/day-close/today", (req, res) => {
  const date = shared.todayISO();
  res.json({ date, dayClose: getDayClose(date) });
});

app.post("/api/day-close/finish", async (req, res) => {
  const date = shared.todayISO();
  const existing = getDayClose(date);
  // Idempotent against a repeated click once today's already fully done —
  // gated on email_ok OR a deliberate skip reason (not just a row existing)
  // so a prior FAILED attempt today still allows a real retry, matching
  // finishDay()'s own retry-on-failure design. A "quiet" or "nothing
  // happened" close is just as done as a real send, so both count here.
  if (existing && existing.source === "manual" && (existing.email_ok || existing.email_skipped_reason)) {
    return res.json({ alreadyDone: true, date, dayClose: existing });
  }
  try {
    const { backupResult, emailResult, emailSkippedReason, dayClose } = await finishDay(date, "manual");
    res.json({
      alreadyDone: false,
      date,
      dayClose,
      backupOk: backupResult.ok,
      backupError: backupResult.ok ? null : backupResult.error,
      emailOk: emailResult.ok,
      emailError: emailResult.ok ? null : emailResult.error,
      emailSkippedReason,
    });
  } catch (err) {
    sendError(res, 500, err.message || "could not finish the day");
  }
});

/* ============================ nightly health report (Phase 8) ============================ */
// NEITHER OF THESE IS LINKED FROM ANY SCREEN, and neither should ever be.
// The spec's hard requirement 5 is that nothing this feature does is
// visible to the operator, and the Setup page is a screen he uses. Both
// exist for the two people the report is sent to, reached with curl.
//
// The report is sent nightly from src/dayClose.js's finishDay(), coupled to
// the summary email's own send decision. These endpoints do not change that
// and do not run on any schedule.
//
// preview builds and renders the exact email WITHOUT sending anything, so
// the body can be read before any of it goes out — and it is what verifies
// a deploy of this phase, since /api/health's `counts` comes from a fixed
// ten-table list and can confirm neither a new module nor a new route.
app.get("/api/health-report/preview", (req, res) => {
  const date = String(req.query.date || "").trim() || shared.todayISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendError(res, 400, "date must be YYYY-MM-DD");
  try {
    const report = buildHealthReport(date);
    res.json({
      date: report.date,
      enabled: healthReportEnabled(),
      recipients: healthRecipients(),
      subject: healthSubject(report),
      text: formatHealthText(report),
      report,
    });
  } catch (err) {
    sendError(res, 500, err.message || "could not build the health report");
  }
});

// Sends the report on demand, to the health recipients only. It cannot
// reach the daily summary's list: src/mailer.js's sendHealthReport() reads
// health_recipient_* and nothing else. Sends no daily summary, writes
// nothing to the database, and changes no schedule — the 20:00 slot and
// "Finish for the day" behave exactly as they did.
app.post("/api/health-report/send-now", async (req, res) => {
  const date = String((req.body && req.body.date) || "").trim() || shared.todayISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendError(res, 400, "date must be YYYY-MM-DD");
  try {
    const result = await sendHealthReport(date);
    res.json({ date, ...result });
  } catch (err) {
    // sendHealthReport() is written never to throw; this is the belt to its
    // braces, so a bug there can never leave this request hanging.
    sendError(res, 500, err.message || "could not send the health report");
  }
});

/* ==================== the daily summary's preview (Phase 12) ====================
   NOT LINKED FROM ANY SCREEN, and it should never be — the same posture as
   GET /api/health-report/preview above, and for the same reason.

   IT EXISTS BECAUSE THE NIGHTLY SUMMARY HAD NO WAY TO BE READ WITHOUT BEING
   SENT. Its only two entry points are the scheduler's 20:00 slot and
   POST /api/day-close/finish, and both put real mail in front of three people.
   Phase 12 changes what that email says, so a way to render it and read it —
   sending nothing, writing nothing, changing no schedule — is the only honest
   way to verify the change on the machine it runs on.

   attachmentNote is null, so the one line about tonight's backup is absent
   from `text`. That line comes from the live backupResult, which a preview has
   none of; nothing this phase changes is in it. Stated rather than left to be
   discovered.
*/
app.get("/api/daily-summary/preview", (req, res) => {
  const date = String(req.query.date || "").trim() || shared.todayISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendError(res, 400, "date must be YYYY-MM-DD");
  try {
    const summary = buildSummary(date);
    res.json({
      date: summary.date,
      subject: subjectFor(summary.date, null),
      recipients: recipients(),
      text: formatSummaryText(summary, null, null),
    });
  } catch (err) {
    sendError(res, 500, err.message || "could not build the daily summary");
  }
});

// Runs once per process startup, not on every scheduler tick — walks
// backward from yesterday over any business days that never got a summary
// out by any means (the normal 20:00 job, an early manual close, or an
// earlier floor run already this startup), closing each one out: real
// activity gets a real catch-up email (noting any empty days just passed),
// no activity gets recorded as closed with no email at all (a Sunday, a
// festival closure — see dayClose.js's runCatchUp() and hasActivity()).
// Never touches today — that stays the 20:00 scheduled slot's and the
// desk sidebar button's job. Not awaited from the require.main block
// below — the desk screen must come up immediately on restart,
// not wait on a backup + SMTP round trip first.
async function runStartupFloorCheck() {
  try {
    const result = await runCatchUp();
    if (result.action === "none") return;
    if (result.gapDates.length) {
      console.log(`startup floor: no activity on ${result.gapDates.join(", ")}`);
    }
    if (result.action === "closed") {
      const o = result.outcome;
      const how = o.emailSkippedReason ? `skipped (${o.emailSkippedReason})` : o.emailResult.ok ? "emailed" : `FAILED (${o.emailResult.error})`;
      console.log(`startup floor: closed out ${result.date} — ${how}`);
    } else if (result.action === "bound") {
      console.error(`startup floor: hit the ${result.gapDates.length}-day lookback bound at ${result.stoppedAt} without finding a covered or active date — check ops_log`);
    }
  } catch (err) {
    console.error("startup floor check failed:", err);
  }
}

/* ============================ documents ============================ */
const CREATABLE_KINDS = new Set(["EST", "TAX", "PROFORMA"]);

app.get("/api/documents", (req, res) => {
  const { kind = "", q = "", from = "", to = "" } = req.query;
  let rows = db
    .prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM document_lines WHERE document_id = d.id) AS line_count,
              COALESCE((SELECT SUM(amount) FROM payments WHERE document_id = d.id AND status = 'live'), 0) AS received,
              COALESCE((SELECT SUM(amount) FROM payments WHERE document_id = d.id AND status = 'cancelled'), 0) AS refund_due
       FROM documents d ORDER BY d.created_at DESC`
    )
    .all();
  const ql = q.trim().toLowerCase();
  rows = rows.filter((d) => {
    if (kind && d.kind !== kind) return false;
    if (from && d.doc_date < from) return false;
    if (to && d.doc_date > to) return false;
    if (ql && !`${d.number} ${d.party_name || ""}`.toLowerCase().includes(ql)) return false;
    return true;
  });
  res.json({ documents: rows });
});

app.get("/api/documents/:id", (req, res) => {
  const document = db.prepare("SELECT * FROM documents WHERE id = ?").get(req.params.id);
  if (!document) return sendError(res, 404, "document not found");
  const lines = db
    .prepare("SELECT * FROM document_lines WHERE document_id = ? ORDER BY line_no")
    .all(req.params.id);
  const payments = paymentsForDocument(req.params.id);
  const balance = balanceForDocument(req.params.id);
  res.json({ document, lines, payments, balance });
});

app.post("/api/documents", (req, res) => {
  const body = req.body || {};
  if (!CREATABLE_KINDS.has(body.kind)) {
    return sendError(res, 400, `kind must be one of ${[...CREATABLE_KINDS].join(", ")}`);
  }
  const rawLines = Array.isArray(body.lines) ? body.lines : [];
  if (!rawLines.length) return sendError(res, 400, "at least one line is required");

  try {
    // Category HSN defaults (Phase 4) — looked up once per request, not per
    // line, since settings rarely change and a bill can have many lines.
    const hsnDefaults = {};
    db.prepare("SELECT key, value FROM settings WHERE key LIKE 'hsn_default:%'")
      .all()
      .forEach((r) => (hsnDefaults[r.key.slice("hsn_default:".length)] = r.value));

    // Resolve each line against the item table server-side. cost_at_sale is
    // always the item's current cost — never client-supplied, since it's an
    // internal margin snapshot no UI ever exposes for editing. description/
    // unit/gst_rate default from the item but the operator can override them
    // per line in the bill editor (matches the prototype's behaviour); the
    // client's value wins when present, the item's when it isn't. hsn falls
    // back further still, to the item's category default (build plan
    // section 5 / Phase 4), since the seed left items.hsn empty for all 288
    // items — never invented, only ever the operator's own entry or a
    // category default they configured in Setup.
    const lines = rawLines.map((l) => {
      let item = null;
      if (l.item_id) {
        item = db.prepare("SELECT * FROM items WHERE id = ?").get(l.item_id);
        if (!item) throw new Error(`unknown item ${l.item_id}`);
      }
      const qty = Number(l.qty);
      const rate = Number(l.rate);
      if (!isFinite(qty) || qty <= 0) throw new Error("each line needs a positive qty");
      if (!isFinite(rate) || rate < 0) throw new Error("each line needs a non-negative rate");
      const gstRate = l.gst_rate !== undefined && l.gst_rate !== null && l.gst_rate !== "" ? Number(l.gst_rate) : item ? item.gst_rate : 0;
      const hsn = l.hsn || (item && item.hsn) || (item && hsnDefaults[item.category]) || null;
      return {
        item_id: item ? item.id : null,
        description: l.description || (item ? [item.brand, item.description].filter(Boolean).join(" ").trim() : ""),
        hsn,
        unit: l.unit || (item ? item.unit : "Nos"),
        qty,
        rate,
        gst_rate: gstRate,
        amount: qty * rate,
        cost_at_sale: item ? item.cost : null,
      };
    });

    const doc_date = body.doc_date || shared.todayISO();
    // Proforma is "identical to tax invoice with the heading swapped" (build
    // plan section 5) — same GST breakup, just not a legal tax invoice.
    const taxed = body.kind === "TAX" || body.kind === "PROFORMA";
    const rate_inclusive = body.rate_inclusive !== false;
    const interstate = !!body.interstate;
    const round = body.round !== false;
    // discount_type/discount_value (Aug 2026 feedback pass) replace a
    // percent-only discount — a flat rupee amount is stored and used exactly
    // as entered, never converted to a percentage and re-derived. No caller
    // in this repo sends discount_pct any more — counter.js, the last one,
    // was deleted in Phase 3 — but the fallback below is kept because the
    // API is not versioned.
    const discountType = body.discount_type === "amount" ? "amount" : "pct";
    const discountValue = Number(body.discount_value != null ? body.discount_value : body.discount_pct) || 0;
    const t = shared.totals({
      lines,
      discount_type: discountType,
      discount_value: discountValue,
      round,
      taxed,
      rate_inclusive,
    });
    // discount_pct is kept only as an informational, backward-compatible
    // percent-equivalent — computed from the actual applied discount, never
    // the other way around, so it can never introduce the float drift a flat
    // amount is specifically trying to avoid.
    const discountPctEquivalent = discountType === "pct" ? discountValue : t.gross ? (t.disc / t.gross) * 100 : 0;

    let cgst = null,
      sgst = null,
      igst = null;
    if (taxed) {
      cgst = interstate ? 0 : t.tax / 2;
      sgst = interstate ? 0 : t.tax / 2;
      igst = interstate ? t.tax : 0;
    }

    const doc = {
      kind: body.kind,
      fy: financialYear(doc_date),
      doc_date,
      party_name: body.party_name || null,
      party_address: body.party_address || null,
      party_gstin: body.party_gstin || null,
      party_state: body.party_state || null,
      party_state_code: body.party_state_code || null,
      party_phone: body.party_phone || null,
      consignee_name: body.consignee_name || null,
      consignee_address: body.consignee_address || null,
      consignee_gstin: body.consignee_gstin || null,
      consignee_state: body.consignee_state || null,
      consignee_state_code: body.consignee_state_code || null,
      transport_mode: body.transport_mode || null,
      payment_mode: body.payment_mode || null,
      place_of_supply: body.place_of_supply || null,
      rate_inclusive,
      interstate,
      discount_pct: discountPctEquivalent,
      discount_type: discountType,
      discount_value: discountValue,
      subtotal: t.gross,
      taxable: t.taxable,
      cgst,
      sgst,
      igst,
      other: 0,
      round_off: t.round_off,
      total: t.total,
      amount_words: shared.words(t.total),
      note: body.note || null,
      pdf_path: null,
      // FIX 2 (Aug 2026): client-generated, one per fresh draft — see
      // billing.js's saveDocument() for the actual dedupe check. Plain
      // string or absent only; never trust it to be well-formed beyond
      // that, since a stray non-string here should not be able to crash a
      // bill save.
      idempotency_key: typeof body.idempotency_key === "string" && body.idempotency_key ? body.idempotency_key : null,
    };

    // The payment tap (plan section 11), sent by public/app.js's saveBill(): the payments land
    // in the same request, and the same outer transaction (src/billing.js),
    // as the save — never a second step after printing.
    //
    // Phase 4 (Aug 2026): body.payments is an ARRAY, because a mixed
    // Cash + UPI bill is stored as two rows, one per mode, so payments.mode
    // stays meaningful for the daily summary's per-mode split. The singular
    // body.payment is still accepted as a one-element array, deliberately:
    // after a deploy the desk browser tab is still running the PREVIOUS
    // public/app.js until someone reloads it, and that build sends the
    // singular form. Dropping it would save that tab's next bill as unpaid,
    // silently — the 15 Aug 2026 incident again.
    //
    // An omitted amount defaults to the full total, matching the Cash/UPI
    // buttons' "assume full amount" — but ONLY when exactly one payment was
    // sent. With two entries it becomes 0, which recordPayment() rejects and
    // which fails the whole save, rather than quietly recording two rows at
    // the full total each.
    // Sending neither field is the normal, allowed unpaid case.
    const rawPayments = Array.isArray(body.payments)
      ? body.payments
      : body.payment
        ? [body.payment]
        : [];
    const payments = [];
    rawPayments.forEach((p) => {
      if (!p || !p.mode) return;
      const amount =
        p.amount !== undefined && p.amount !== null && p.amount !== ""
          ? Number(p.amount)
          : rawPayments.length === 1
            ? t.total
            : 0;
      payments.push({
        mode: p.mode,
        amount,
        reference: p.reference || null,
        received_at: p.received_at || null,
        note: p.note || null,
      });
    });

    const result = saveDocument(doc, lines, payments);
    res.status(201).json({ document: result, total: t.total });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

app.post("/api/documents/:id/cancel", (req, res) => {
  try {
    const result = voidDocument(req.params.id, (req.body || {}).reason || null);
    res.json({ result });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

// Record a payment against an already-saved document — the "balance
// collected later" path from plan section 11's full UI, separate from the
// payment tap that rides along with POST /api/documents.
app.post("/api/documents/:id/payments", (req, res) => {
  const document = db.prepare("SELECT id FROM documents WHERE id = ?").get(req.params.id);
  if (!document) return sendError(res, 404, "document not found");
  const body = req.body || {};
  try {
    const payment = recordPayment(req.params.id, {
      amount: body.amount,
      mode: body.mode,
      reference: body.reference || null,
      received_at: body.received_at || null,
      note: body.note || null,
    });
    res.status(201).json({ payment, balance: balanceForDocument(req.params.id) });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

app.get("/api/documents/:id/payments", (req, res) => {
  const document = db.prepare("SELECT id FROM documents WHERE id = ?").get(req.params.id);
  if (!document) return sendError(res, 404, "document not found");
  res.json({ payments: paymentsForDocument(req.params.id), balance: balanceForDocument(req.params.id) });
});

/* ============================ printing (Phase 5) ============================ */
// One click, no dialog: renders the document via a hidden Chrome tab (see
// src/pdf.js), writes the PDF to the archive, then sends it to the printer
// chosen in Setup. The PDF write happens before the print attempt, so a
// printer failure (offline, wrong queue) never costs the archival copy —
// build plan section 7. Works on any document status; a cancelled document
// can still be reprinted for the paper record.
app.post("/api/documents/:id/print", async (req, res) => {
  const document = db.prepare("SELECT * FROM documents WHERE id = ?").get(req.params.id);
  if (!document) return sendError(res, 404, "document not found");
  const printerRow = db.prepare("SELECT value FROM settings WHERE key = 'printer_name'").get();
  const printerName = printerRow && printerRow.value ? printerRow.value : null;
  try {
    const result = await pdf.printDocument(document, printerName);
    res.json(result);
  } catch (err) {
    // renderDocumentPdf() itself failed — no PDF was written at all (Chrome
    // missing, the app page errored before it could render). Distinct from
    // printDocument()'s own caught printer failure, which still returns 200
    // with printed:false because the PDF *did* get archived in that case.
    sendError(res, 500, err.message || "could not generate the PDF");
  }
});

app.get("/api/printers", async (req, res) => {
  try {
    const printers = await platform.listPrinters();
    res.json({ printers });
  } catch (err) {
    sendError(res, 500, err.message || "could not list printers");
  }
});

app.get("/api/printers/status", async (req, res) => {
  const printerRow = db.prepare("SELECT value FROM settings WHERE key = 'printer_name'").get();
  const printer = req.query.printer || (printerRow && printerRow.value) || null;
  try {
    const status = await platform.printerStatus(printer);
    res.json({ printer, ...status });
  } catch (err) {
    sendError(res, 500, err.message || "could not check printer status");
  }
});

/* ============================ vendor offers ============================ */
// A quotation snapshot only — never touches items.qty or items.cost.
app.get("/api/vendor-offers", (req, res) => {
  const offers = db
    .prepare(
      `SELECT o.*, (SELECT COUNT(*) FROM vendor_offer_lines WHERE offer_id = o.id) AS line_count
       FROM vendor_offers o ORDER BY o.created_at DESC`
    )
    .all();
  res.json({ offers });
});

app.get("/api/vendor-offers/:id", (req, res) => {
  const offer = db.prepare("SELECT * FROM vendor_offers WHERE id = ?").get(req.params.id);
  if (!offer) return sendError(res, 404, "offer not found");
  const lines = db.prepare("SELECT * FROM vendor_offer_lines WHERE offer_id = ?").all(req.params.id);
  res.json({ offer, lines });
});

app.post("/api/vendor-offers", (req, res) => {
  const body = req.body || {};
  const rawLines = Array.isArray(body.lines) ? body.lines : [];
  if (!rawLines.length) return sendError(res, 400, "at least one line is required");
  try {
    const id = ulid();
    const at = nowISO();
    const pct = Number(body.offer_pct) || 0;
    let totalCost = 0;
    const lines = rawLines.map((l) => {
      const qty = Number(l.qty) || 0;
      const cost = Number(l.cost_at_offer) || 0;
      totalCost += qty * cost;
      return { item_id: l.item_id || null, description: l.description || "", brand: l.brand || null, category: l.category || null, qty, cost_at_offer: cost };
    });
    const totalOffer = totalCost * (pct / 100);

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO vendor_offers (id, vendor, offer_date, offer_pct, note, total_cost, total_offer, pdf_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
      ).run(id, body.vendor || null, body.offer_date || shared.todayISO(), pct, body.note || null, totalCost, totalOffer, at);
      const insertLine = db.prepare(
        `INSERT INTO vendor_offer_lines (offer_id, item_id, description, brand, category, qty, cost_at_offer)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      lines.forEach((l) => insertLine.run(id, l.item_id, l.description, l.brand, l.category, l.qty, l.cost_at_offer));
    });
    tx();
    res.status(201).json({ id, totalCost, totalOffer });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

/* ============================ settings ============================ */
app.get("/api/settings", (req, res) => {
  const rows = db.prepare("SELECT key, value FROM settings").all();
  const settings = {};
  rows.forEach((r) => (settings[r.key] = r.value));
  res.json({ settings });
});

app.put("/api/settings", (req, res) => {
  const body = req.body || {};
  for (const [k, v] of Object.entries(body)) {
    if (k.startsWith("hsn_default:")) {
      const err = hsnError(v);
      if (err) return sendError(res, 400, `${k}: ${err}`);
    }
    if (k === "hsn_summary_depth" && v !== "4" && v !== "6" && v !== 4 && v !== 6) {
      return sendError(res, 400, "hsn_summary_depth must be 4 or 6");
    }
    if (k === "invoice_shrink_floor_pct") {
      const n = Number(v);
      if (!isFinite(n) || n <= 0 || n > 100) {
        return sendError(res, 400, "invoice_shrink_floor_pct must be a number between 1 and 100");
      }
    }
    if (k === "email_attach_backup" && !["daily", "weekly", "never"].includes(v)) {
      return sendError(res, 400, "email_attach_backup must be daily, weekly or never");
    }
    // One rule for both recipient lists (Phase 8 widened the pattern rather
    // than adding a second, identical check beside it) — the daily summary's
    // three addresses and the health report's three.
    if (/^(email|health)_recipient_[123]$/.test(k) && String(v).trim() !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v).trim())) {
      return sendError(res, 400, `${k}: does not look like an email address`);
    }
    // A health threshold that cannot be read as a number would be silently
    // ignored by src/healthReport.js's threshold(), which falls back to its
    // own default — safe, but a silent default where a real value was meant
    // is this project's signature defect. Refuse it here instead.
    if (/^health_flag_/.test(k)) {
      const n = Number(v);
      if (!isFinite(n) || n < 0) return sendError(res, 400, `${k}: must be a number, zero or above`);
    }
    if (k === "health_report_enabled" && String(v) !== "0" && String(v) !== "1") {
      return sendError(res, 400, "health_report_enabled must be 0 or 1");
    }
    if (k === "smtp_sender_email" && String(v).trim() !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v).trim())) {
      return sendError(res, 400, "smtp_sender_email: does not look like an email address");
    }
  }
  const upsert = db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  );
  const tx = db.transaction((entries) => {
    for (const [k, v] of entries) upsert.run(k, String(v));
  });
  try {
    tx(Object.entries(body));
    const rows = db.prepare("SELECT key, value FROM settings").all();
    const settings = {};
    rows.forEach((r) => (settings[r.key] = r.value));
    res.json({ settings });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

/* ============================ counters ============================ */
// A counter's name is "EST" or "KIND:FY" (see documents.js counterName()) —
// the part before ":" is always the document kind it allocates numbers for.
function counterKind(name) {
  return name.split(":")[0];
}
// Whether a counter has actually been used to number a real document yet
// (any status, including cancelled — a cancelled number still stays
// consumed). This is the real invariant to protect, not "does a counters
// row exist": scripts/seed.js now pre-creates the EST row at its configured
// starting value before any document exists, so row-existence alone can no
// longer stand in for "is this series live".
function counterInUse(name) {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM documents WHERE kind = ?").get(counterKind(name));
  return n > 0;
}

app.get("/api/counters", (req, res) => {
  const counters = db.prepare("SELECT name, next_value FROM counters").all();
  res.json({ counters: counters.map((c) => ({ ...c, in_use: counterInUse(c.name) })) });
});

// One-time initialisation of a counter's starting number, e.g. carrying the
// physical bill book's next estimate number (7070) into the app. Only
// succeeds while no document has actually been issued off it yet — once one
// has (even a cancelled one), the counter is live and this must not be able
// to move it, per the "cancelled numbers stay consumed" invariant. A
// counters row existing on its own (e.g. the seed-time EST default) does not
// block this — it can still be overwritten right up until real use starts.
app.post("/api/counters/:name/start", (req, res) => {
  const nextValue = Number((req.body || {}).next_value);
  if (!isFinite(nextValue) || nextValue < 1) return sendError(res, 400, "next_value must be a positive number");
  if (counterInUse(req.params.name)) {
    return sendError(res, 409, `documents have already been issued off "${req.params.name}" — the starting number can no longer be changed`);
  }
  db.prepare(
    `INSERT INTO counters (name, next_value) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET next_value = excluded.next_value`
  ).run(req.params.name, nextValue);
  res.status(201).json({ name: req.params.name, next_value: nextValue });
});

/* ============================ money we owe (Phase 7b) ============================ */
// The other side of the money. GET /api/reports/outstanding-balances answers
// "who owes us and how much is still due" from real documents; this answers the
// same question for money going OUT, from entries the operator types himself.
// Nothing here reads documents, payments, stock or margin, and nothing here is
// derived — he is the source.
//
// src/owed.js is the single writer and the single reader, so every rule lives
// in one place. In particular the rule that what has been paid may never exceed
// what is owed has TWO halves there, because unlike documents.total the amount
// owed is editable: a payment cannot go over, AND the amount cannot be dropped
// below what has already gone out. Neither half is enforced here.
//
// Every response carries `totals`, so the screen never has to make a second
// request to redraw the card's Total row, and the figure cannot drift from the
// rows it sums.
//
// There is no DELETE, matching items: removal is `archived`, and an undone
// payment is flagged rather than deleted.
app.get("/api/owed", (req, res) => {
  res.json({
    owed: listOwed({ includeArchived: !!req.query.include_archived }),
    totals: owedTotals(),
  });
});

app.post("/api/owed", (req, res) => {
  try {
    res.status(201).json({ entry: createOwed(req.body || {}), totals: owedTotals() });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

// The four writable fields save independently — the card sends one at a time,
// never a whole row — so this forwards only the keys actually present. Passing
// through an `amount: undefined` on a name-only save would make updateOwed()
// read it as an edit to the amount and throw, so the hasOwnProperty test is
// load-bearing rather than defensive.
app.patch("/api/owed/:id", (req, res) => {
  const body = req.body || {};
  const fields = {};
  for (const key of ["who", "amount", "note", "archived"]) {
    if (Object.prototype.hasOwnProperty.call(body, key)) fields[key] = body[key];
  }
  try {
    res.json({ entry: updateOwed(Number(req.params.id), fields), totals: owedTotals() });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

app.get("/api/owed/:id/payments", (req, res) => {
  const entry = getOwed(Number(req.params.id));
  if (!entry) return sendError(res, 404, "That entry is no longer there. Reload the page and try again.");
  res.json({ entry, payments: paymentsForOwed(entry.id) });
});

app.post("/api/owed/:id/payments", (req, res) => {
  const body = req.body || {};
  try {
    const payment = recordOwedPayment(Number(req.params.id), {
      amount: body.amount,
      mode: body.mode,
      reference: body.reference || null,
      paid_on: body.paid_on || null,
      note: body.note || null,
    });
    res.status(201).json({ payment, entry: getOwed(Number(req.params.id)), totals: owedTotals() });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

// Five path segments, so it cannot collide with the four-segment
// /api/owed/:id/payments above however Express orders its routes.
app.post("/api/owed/payments/:paymentId/cancel", (req, res) => {
  try {
    const payment = cancelOwedPayment(Number(req.params.paymentId));
    res.json({ payment, entry: getOwed(payment.owed_id), totals: owedTotals() });
  } catch (err) {
    sendError(res, 400, err.message);
  }
});

/* ============================ static frontend ============================ */
app.use("/lib", express.static(path.join(__dirname, "lib")));
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "index.html"));
});

// Anything under /api/* that didn't match a route is a bad request, not a
// document to serve — keep the frontend's fetch() calls getting JSON back.
app.use("/api", (req, res) => sendError(res, 404, "not found"));

app.use((err, req, res, next) => {
  console.error(err);
  sendError(res, 500, "internal error");
});

if (require.main === module) {
  const HOST = process.env.HOST || "127.0.0.1";
  const PORT = Number(process.env.PORT) || 4173;
  app.listen(PORT, HOST, () => {
    console.log(`Counter Desk listening on http://${HOST}:${PORT}`);
  });
  // Only when this process is actually the running server — never when
  // server.js is require()'d as a library (e.g. a future test), so nothing
  // outside the real deployed process ever ticks the backup/email/export
  // schedule. See src/scheduler.js for why this lives inside the process
  // rather than an OS-level scheduled task.
  startScheduler();
  runStartupFloorCheck().catch((err) => console.error("startup floor check failed:", err));
}

module.exports = app;
