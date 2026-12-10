"use strict";
const fs = require("fs");
const path = require("path");
const { DATA_DIR } = require("./db");
const platform = require("./platform");
const { recordOpsEvent } = require("./opsLog");

// Same env fallback as src/server.js's app.listen() — duplicated rather than
// imported to avoid coupling this module to server.js's module-load order;
// both read the same two env vars so they always agree on the real address.
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT) || 4173;

const ARCHIVE_DIR = path.join(DATA_DIR, "archive");

// Every document prints A5 — the shop printer stays loaded with A5 only, so
// nothing else is ever an option (confirmed with the owner, 11 Aug 2026;
// this used to branch EST vs TAX/PROFORMA against A4, removed along with
// the rest of the per-document-type paper logic — see the project notes and
// public/app.js's preparePrintDOM()).
const PAPER = "A5";

// Deterministic from the document alone, recomputed on every call rather than
// read back from documents.pdf_path — that column is written once as NULL by
// createDocument() and never updated after (the project notes' immutability
// invariant: there is no updateDocument()), so this function, not a stored
// path, is the source of truth for where a document's archived PDF lives.
// "/" can appear in a TAX/PROFORMA number (e.g. "CD/2026-27/0001") and is not
// safe in a filename, so it's replaced with "-"; an EST number has no slash.
function archivePdfPath(doc) {
  const safeNumber = String(doc.number).replace(/[\\/]/g, "-");
  return path.join(ARCHIVE_DIR, doc.fy, doc.kind, `${safeNumber}.pdf`);
}

let puppeteer; // required lazily so a missing/broken Chrome only breaks printing, not the whole server
function loadPuppeteer() {
  if (!puppeteer) puppeteer = require("puppeteer-core");
  return puppeteer;
}

// page.pdf() is normally sub-second once data-print-ready is set (the 20s
// waitForFunction above has already done the actual waiting) — this bound
// exists only to catch a wedged renderer, not to budget for real work.
const PDF_RENDER_TIMEOUT_MS = 15000;
// Matches the incident this was added for: a print request that hangs
// indefinitely must still free itself within a bounded, human-sized wait.
const BROWSER_CLOSE_TIMEOUT_MS = 10000;

// Races `promise` against a timer. The loser is never awaited again, but a
// no-op .catch() is attached to `promise` up front regardless of which one
// wins — Node 24 terminates the whole process on an unhandled rejection, and
// without this, a promise that keeps running after we've already timed out
// on it (page.pdf() and browser.close() have no cancellation token; the
// underlying work just keeps going) would eventually reject into nothing and
// take the server down over a print job nobody is waiting on anymore.
function withTimeout(promise, ms, message) {
  promise.catch(() => {});
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Every ops_log row this module writes carries the document id in `detail`
// (recordOpsEvent has no document_id column — see migrations/006) so a
// stuck print is diagnosable from `SELECT * FROM ops_log WHERE kind =
// 'print' ORDER BY id DESC`: the last stage logged for a given doc id is
// where it got stuck, and an 'error' row (rather than a missing next stage)
// means the new bounds above actually caught something instead of it
// hanging silently the way the 12 Aug incident did.
function logStage(doc, stage, status, extra) {
  const detail = extra ? `${stage} doc=${doc.id} ${extra}` : `${stage} doc=${doc.id}`;
  recordOpsEvent("print", status, detail);
}

// Best-effort cleanup: never lets the caller's result depend on whether the
// browser actually closes. The PDF is already on disk by the time this
// runs (renderDocumentPdf's archive-before-print ordering, see below), so a
// wedged browser must free the request, not fail it.
async function closeBrowserBounded(browser, doc) {
  try {
    await withTimeout(browser.close(), BROWSER_CLOSE_TIMEOUT_MS, `browser.close() timed out after ${BROWSER_CLOSE_TIMEOUT_MS}ms`);
    logStage(doc, "browser_closed", "success");
  } catch (err) {
    try {
      browser.process()?.kill("SIGKILL");
    } catch (killErr) {
      // best-effort — nothing further to do if even the kill fails
    }
    logStage(doc, "browser_close_failed", "error", `: ${err.message || err}`);
  }
}

// Renders the document to PDF by driving a hidden Chrome tab through the
// actual running app (http://HOST:PORT/?autoprint=<id>) rather than
// re-deriving the print template server-side — see public/app.js's
// tryAutoPrint()/preparePrintDOM(). This reuses the exact same HTML, CSS and
// shrink-to-fit measurement the interactive "Print via browser" path already
// uses (and that's already been verified against real rendered PDFs — see
// the project notes' printing convention), so the two can never drift apart.
//
// Writes the PDF into the archive BEFORE the caller attempts to print it —
// build plan section 7's "if printing fails the document must still exist
// with its number intact" — so a print failure never costs the archival copy.
async function renderDocumentPdf(doc) {
  const pdfPath = archivePdfPath(doc);
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  logStage(doc, "render_started", "success");

  const pptr = loadPuppeteer();
  const browser = await pptr.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    const url = `http://${HOST}:${PORT}/?autoprint=${encodeURIComponent(doc.id)}`;
    await page.goto(url, { waitUntil: "load" });
    await page.waitForFunction(
      () => document.body.hasAttribute("data-print-ready") || document.body.hasAttribute("data-print-error"),
      { timeout: 20000 }
    );
    const printError = await page.evaluate(() => document.body.getAttribute("data-print-error"));
    if (printError) throw new Error(`could not render document for print: ${printError}`);
    // #printBill only becomes visible under print media (style.css's
    // @media print block) — force it explicitly rather than relying on
    // page.pdf()'s own default, so a Puppeteer version change can never
    // silently turn this into a blank page.
    await page.emulateMediaType("print");
    await withTimeout(
      page.pdf({ path: pdfPath, printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false }),
      PDF_RENDER_TIMEOUT_MS,
      `page.pdf() timed out after ${PDF_RENDER_TIMEOUT_MS}ms`
    );
    logStage(doc, "pdf_written", "success", `path=${pdfPath}`);
  } catch (err) {
    logStage(doc, "pdf_write_failed", "error", `: ${err.message || err}`);
    throw err;
  } finally {
    await closeBrowserBounded(browser, doc);
  }
  return pdfPath;
}

// Full Phase 5 print path: render + archive the PDF (always attempted
// first), then hand it to the platform's printer. A print failure (offline
// printer, no queue configured, etc.) is returned rather than thrown, since
// by that point the PDF — the part that has to survive — is already on disk.
//
// Checks printerStatus() first when a specific printer is chosen, rather
// than only trusting printPdf()'s own success/failure — found while testing
// the "kill the printer, click again" gate: CUPS's `lp` (and, by the same
// queue-then-spool design, Windows' spooler under pdf-to-printer) happily
// *accepts* a job for a disabled/unreachable printer and returns success
// immediately; the job then sits queued forever with no paper ever coming
// out and no error the operator would ever see. Skipped when no printer is
// explicitly chosen (blank = OS default) — printerStatus(null) can't know
// which physical printer that resolves to, so there's nothing to pre-check;
// printPdf()'s own result is still the right signal in that case.
async function printDocument(doc, printerName) {
  const pdfPath = await renderDocumentPdf(doc);
  try {
    if (printerName) {
      const status = await platform.printerStatus(printerName);
      logStage(doc, "printer_status_checked", "success", `printer=${printerName} online=${status.online} message=${status.message || ""}`);
      if (!status.online) {
        throw new Error(status.message ? `printer offline — ${status.message}` : "printer offline");
      }
    } else {
      logStage(doc, "printer_status_checked", "success", "(skipped — no printer selected)");
    }

    logStage(doc, "print_submitted", "success", `printer=${printerName || "(system default)"}`);
    try {
      // Offline-detection fix (Aug 2026 feedback pass): win.js's printPdf()
      // now verifies the job actually left the print queue before
      // resolving, rather than trusting SumatraPDF's own "handed off to the
      // spooler" success — see its own comment for the full incident. This
      // callback is how that verification's stages (print_job_verifying,
      // then print_job_confirmed or print_job_not_confirmed) get the same
      // doc-correlated ops_log treatment as every other stage in this file,
      // without win.js needing to know about `doc` or ops_log at all.
      await platform.printPdf(pdfPath, printerName || null, PAPER, (stage, status, detail) => {
        logStage(doc, stage, status, detail);
      });
    } catch (err) {
      logStage(doc, "print_returned", "error", `: ${err.message || err}`);
      throw err;
    }
    logStage(doc, "print_returned", "success");
    return { pdfPath, printed: true, printError: null };
  } catch (err) {
    return { pdfPath, printed: false, printError: err.message || String(err) };
  }
}

module.exports = { ARCHIVE_DIR, archivePdfPath, renderDocumentPdf, printDocument };
