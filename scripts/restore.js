"use strict";
// Restores a chosen backup into a SCRATCH copy — never over the live
// database (Phase 6 spec, section 7). The point is for this to be safe
// enough to actually practise: nothing here ever opens, writes to, or even
// touches the real desk.sqlite. It only reads a backup file and a fresh
// copy of it.
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const { backupsDir, listBackups } = require("../src/backupOps");
const { resolveDataDir } = require("./lib/dataDir");

const TABLES = ["items", "price_history", "stock_moves", "documents", "document_lines", "payments", "vendor_offers", "vendor_offer_lines", "settings", "counters"];

function scratchDir() {
  return path.join(resolveDataDir(), "restore-scratch");
}

function pickBackup(nameArg) {
  const dir = backupsDir();
  const files = listBackups(dir); // newest first
  if (!files.length) throw new Error(`no backups found in ${dir}`);
  if (!nameArg) return files[0];
  const match = files.find((f) => f.name === nameArg);
  if (!match) throw new Error(`backup "${nameArg}" not found in ${dir}`);
  return match;
}

// A plain file copy, not db.backup() — the source is already a consistent
// snapshot (that's what db.backup() produced in the first place), so this
// is just moving bytes into a scratch location, never opening the live
// database at all.
function restoreToScratch(backupFile) {
  const dir = scratchDir();
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `restored-${path.basename(backupFile.path)}`);
  fs.copyFileSync(backupFile.path, dest);
  return dest;
}

// Opens the SCRATCH copy only, read-only, in its own connection — never the
// live database, never the shared src/db.js singleton. Row counts plus the
// same stock-ledger invariant scripts/check-stock.js checks, so "restore
// and open it" (the gate) also confirms the backup is actually usable, not
// just that the file exists.
function verify(scratchPath) {
  const db = new Database(scratchPath, { readonly: true });
  try {
    const counts = {};
    for (const t of TABLES) counts[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;

    const items = db.prepare("SELECT id, description, brand, qty FROM items").all();
    const sums = db.prepare("SELECT item_id, SUM(delta) AS s FROM stock_moves GROUP BY item_id").all();
    const sumByItem = new Map(sums.map((r) => [r.item_id, r.s]));
    const mismatches = [];
    for (const it of items) {
      const moveSum = sumByItem.get(it.id) || 0;
      if (Math.abs(it.qty - moveSum) > 1e-6) mismatches.push(`${it.description}${it.brand ? " — " + it.brand : ""}`);
    }
    return { counts, mismatches };
  } finally {
    db.close();
  }
}

function listAvailable() {
  const dir = backupsDir();
  const files = listBackups(dir);
  console.log(`${files.length} backup(s) in ${dir}:`);
  files.slice(0, 15).forEach((f) => console.log(`  ${f.name}`));
  if (files.length > 15) console.log(`  ...and ${files.length - 15} more`);
  return files;
}

function main() {
  const arg = process.argv[2];
  if (arg === "--list") {
    listAvailable();
    return;
  }

  const chosen = pickBackup(arg);
  console.log(`Restoring "${chosen.name}" into a scratch copy — the live database is never touched.`);
  const scratchPath = restoreToScratch(chosen);
  console.log(`Scratch copy written to: ${scratchPath}`);

  const { counts, mismatches } = verify(scratchPath);
  console.log("\nRow counts in this backup:");
  Object.entries(counts).forEach(([t, n]) => console.log(`  ${t}: ${n}`));

  if (mismatches.length) {
    console.error(`\nSTOCK LEDGER: ${mismatches.length} mismatch(es) in this backup:`);
    mismatches.slice(0, 10).forEach((m) => console.error(`  ${m}`));
    process.exitCode = 1;
  } else {
    console.log("\nStock ledger: consistent.");
  }

  console.log(`\nThis is a scratch copy only, at:\n  ${scratchPath}\nThe live database was never opened. Delete this file whenever you're done — the app never reads it.`);
}

if (require.main === module) main();

module.exports = { pickBackup, restoreToScratch, verify, listAvailable, scratchDir };
