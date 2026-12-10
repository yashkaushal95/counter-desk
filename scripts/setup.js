"use strict";
// The one-command Windows (and macOS) deployment script (Phase 6 spec,
// section 1; PLATFORM_ADDENDUM.md section 7). Runs all nine steps in order,
// printing a clear PASS/FAIL for each, and never stops early on a step that
// isn't actually fatal (an empty database or a missing printer are both
// expected on a truly fresh machine, before the human has copied the
// database over or picked a printer in Setup) — the goal is one command
// that reports the whole picture, not one that halts on the first thing
// that isn't perfect yet.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const pkg = require("../package.json");
const { resolveDataDir } = require("./lib/dataDir");

const ROOT = path.join(__dirname, "..");
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT) || 4173;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function checkHealth(host, port) {
  const res = await fetch(`http://${host}:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`health check returned HTTP ${res.status}`);
  return res.json();
}

const results = [];

async function runStep(number, title, fn) {
  console.log(`\nStep ${number} — ${title}`);
  let result;
  try {
    result = await fn();
  } catch (err) {
    result = { ok: false, message: err.message || String(err) };
  }
  results.push({ number, title, ...result });
  const tag = result.ok ? "PASS" : "FAIL";
  String(result.message || "")
    .split("\n")
    .forEach((line, i) => console.log(`  [${i === 0 ? tag : "    "}] ${line}`));
  return result;
}

/* ---------- Step 1: Node version ---------- */
function stepNodeVersion() {
  const required = pkg.engines.node; // "24.x"
  const requiredMajor = Number(String(required).replace(/\D.*$/, ""));
  const actualMajor = Number(process.versions.node.split(".")[0]);
  if (actualMajor !== requiredMajor) {
    return {
      ok: false,
      message: `Running Node ${process.version}, but this app needs Node ${required}. Install it (winget install OpenJS.NodeJS.LTS on Windows) and run setup again.`,
    };
  }
  return { ok: true, message: `Node ${process.version} matches the required ${required}.` };
}

/* ---------- Step 2: directories ---------- */
function stepDirs() {
  const { backupsDir } = require("../src/backupOps");
  const dataDir = resolveDataDir();
  const archiveDir = path.join(dataDir, "archive");
  const logDir = path.join(dataDir, "logs");
  const backupDir = backupsDir();
  [dataDir, archiveDir, logDir, backupDir].forEach((d) => fs.mkdirSync(d, { recursive: true }));
  return {
    ok: true,
    message: `Data: ${dataDir}\nArchive: ${archiveDir}\nLogs: ${logDir}\nBackups: ${backupDir}`,
  };
}

/* ---------- Step 3: seeded database present? ---------- */
function stepSeededDb() {
  const { migrate } = require("../src/migrate");
  const { db, DB_PATH } = require("../src/db");
  migrate();
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM items").get();
  if (n === 0) {
    return {
      ok: false,
      message:
        `No stock found yet (0 items) at ${DB_PATH}.\n` +
        `On the Mac: run "npm run backup", then copy the newest .sqlite file it writes into the ` +
        `backups folder onto this machine, place it at exactly:\n    ${DB_PATH}\n` +
        `(overwriting the empty one setup just created), then restart the server. Never run ` +
        `"npm run seed" on this machine — see PLATFORM_ADDENDUM.md section 6.`,
    };
  }
  return { ok: true, message: `Found ${n} item(s) already in the database — looks seeded.` };
}

/* ---------- Step 4: backup destination ---------- */
function stepBackupDir() {
  const { db } = require("../src/db");
  const platform = require("../src/platform");
  const { looksLikeOwnPlatformPath } = require("../src/backupOps");
  const existing = db.prepare("SELECT value FROM settings WHERE key = 'backup_dir'").get();
  // A value left over from a different machine (e.g. carried inside a
  // transplanted database — PHASE6_WINDOWS_DEPLOYMENT.md step 2) is treated
  // as unset rather than trusted; see looksLikeOwnPlatformPath() in
  // src/backupOps.js for why. This also self-heals the stored setting the
  // next time setup runs, the same way a genuinely blank value already did.
  const existingValid = existing && existing.value && looksLikeOwnPlatformPath(existing.value) ? existing.value : null;
  const autoDetected = platform.defaultBackupDir();
  const isFallback = autoDetected === path.join(platform.defaultDataDir(), "Backups");

  if (!existingValid) {
    db.prepare(
      `INSERT INTO settings (key, value) VALUES ('backup_dir', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(autoDetected);
  }
  const effective = existingValid || autoDetected;
  fs.mkdirSync(effective, { recursive: true });

  return {
    ok: true,
    message: isFallback
      ? `No OneDrive/iCloud folder detected — backups will go to ${effective} (local only, until a cloud folder is set up). Change this anytime in Setup → Backups & exports.`
      : `Backups will go to ${effective} (auto-detected cloud folder). Change this anytime in Setup → Backups & exports.`,
  };
}

/* ---------- Step 5: printers ---------- */
async function stepPrinters() {
  const platform = require("../src/platform");
  let printers;
  try {
    printers = await platform.listPrinters();
  } catch (err) {
    return { ok: false, message: `Could not list printers: ${err.message}` };
  }
  if (!printers.length) {
    return {
      ok: true,
      message: "No printers found by this machine yet. Once one is installed, pick it from Setup → Printing — until then the app uses the system default.",
    };
  }
  const lines = printers.map((p) => `- ${p.name}${p.isDefault ? " (system default)" : ""}`);
  return {
    ok: true,
    message: `Found ${printers.length} printer(s):\n${lines.join("\n")}\nNothing was changed automatically — pick one from Setup → Printing if you don't want the system default.`,
  };
}

/* ---------- Step 6: autostart ---------- */
function stepAutostart() {
  const platform = require("../src/platform");
  try {
    const result = platform.installAutostart({});
    return { ok: true, message: result.instructions || "Autostart installed." };
  } catch (err) {
    return { ok: false, message: `Could not install autostart: ${err.message}` };
  }
}

/* ---------- Step 7: desktop shortcuts ---------- */
function stepShortcuts() {
  const { createDesktopShortcuts } = require("./lib/desktopShortcuts");
  const list = createDesktopShortcuts({ host: HOST, port: PORT });
  const failed = list.filter((r) => !r.ok);
  return {
    ok: failed.length === 0,
    message: list.map((r) => `${r.ok ? "created" : "FAILED"}: ${r.name}${r.error ? " — " + r.error : ""}`).join("\n"),
  };
}

/* ---------- Step 8: smoke test ---------- */
async function ensureServerRunning() {
  const already = await checkHealth(HOST, PORT).catch(() => null);
  if (already) return { spawned: false, proc: null };

  const proc = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    cwd: ROOT,
    stdio: "ignore",
    env: process.env,
  });
  const start = Date.now();
  while (Date.now() - start < 15000) {
    const h = await checkHealth(HOST, PORT).catch(() => null);
    if (h) return { spawned: true, proc };
    await sleep(300);
  }
  try {
    proc.kill();
  } catch (err) {
    // Already gone.
  }
  throw new Error("server did not become healthy within 15 seconds");
}

async function testPrintPage() {
  const platform = require("../src/platform");
  const { db } = require("../src/db");
  const printerRow = db.prepare("SELECT value FROM settings WHERE key = 'printer_name'").get();
  const printerName = printerRow && printerRow.value ? printerRow.value : null;

  const tmpPdf = path.join(os.tmpdir(), `desk-setup-test-${Date.now()}.pdf`);
  let puppeteer;
  try {
    puppeteer = require("puppeteer-core");
  } catch (err) {
    return { ok: false, message: `puppeteer-core is not available: ${err.message}` };
  }

  let browser;
  try {
    browser = await puppeteer.launch({ channel: "chrome", headless: true });
    const page = await browser.newPage();
    await page.setContent(
      `<html><body style="font-family:sans-serif;padding:40px">
        <h2>Counter Desk — setup test page</h2>
        <p>Printed by "npm run setup" on ${new Date().toLocaleString()}.</p>
        <p>If this printed, the print path (Chrome to PDF to printer) is working end to end.</p>
      </body></html>`
    );
    await page.pdf({ path: tmpPdf, format: "A5" });
  } catch (err) {
    return { ok: false, message: `Could not render a test PDF (is Chrome installed?): ${err.message}` };
  } finally {
    if (browser) await browser.close();
  }

  if (process.env.DESK_SETUP_SKIP_PRINT_TEST === "1") {
    return { ok: true, message: `Test PDF generated (not sent to a printer — DESK_SETUP_SKIP_PRINT_TEST=1): ${tmpPdf}` };
  }

  try {
    if (printerName) {
      const status = await platform.printerStatus(printerName);
      if (!status.online) throw new Error(`printer "${printerName}" appears offline: ${status.message || "no detail"}`);
    }
    await platform.printPdf(tmpPdf, printerName, "A5");
    return { ok: true, message: `Sent a test page to ${printerName || "the system default printer"} — check the tray.` };
  } catch (err) {
    return { ok: false, message: `Could not print a test page (${err.message}). Not fatal — pick/fix the printer later from Setup → Printing.` };
  } finally {
    try {
      fs.unlinkSync(tmpPdf);
    } catch (err) {
      // Best-effort cleanup.
    }
  }
}

async function stepSmokeTest() {
  const lines = [];
  let allCritical = true;
  let spawnedInfo = { spawned: false, proc: null };

  try {
    spawnedInfo = await ensureServerRunning();
    const health = await checkHealth(HOST, PORT);
    lines.push(`health check: ok (build ${health.buildId})`);
  } catch (err) {
    lines.push(`health check: FAILED — ${err.message}`);
    allCritical = false;
  }

  const printResult = await testPrintPage().catch((err) => ({ ok: false, message: err.message }));
  lines.push(`test print: ${printResult.ok ? "ok" : "FAILED (non-fatal)"} — ${printResult.message}`);

  let backupResult = null;
  try {
    const { runBackup } = require("../src/backupOps");
    backupResult = await runBackup();
    if (!backupResult.ok) throw new Error(backupResult.error);
    lines.push(`backup: ok — ${backupResult.path}`);
  } catch (err) {
    lines.push(`backup: FAILED — ${err.message}`);
    allCritical = false;
  }

  if (backupResult && backupResult.ok) {
    try {
      const { restoreToScratch, verify } = require("./restore");
      const scratchPath = restoreToScratch({ path: backupResult.path });
      const { counts, mismatches } = verify(scratchPath);
      fs.unlinkSync(scratchPath);
      lines.push(`restore-to-scratch: ok — ${counts.items} item(s), stock ledger ${mismatches.length ? mismatches.length + " mismatch(es)" : "consistent"}`);
      if (mismatches.length) allCritical = false;
    } catch (err) {
      lines.push(`restore-to-scratch: FAILED — ${err.message}`);
      allCritical = false;
    }
  } else {
    lines.push("restore-to-scratch: skipped (no backup to restore)");
  }

  if (spawnedInfo.spawned && spawnedInfo.proc) {
    try {
      spawnedInfo.proc.kill();
    } catch (err) {
      // Already gone.
    }
  }

  return { ok: allCritical, message: lines.join("\n") };
}

/* ---------- run ---------- */
async function main() {
  console.log(`Counter Desk — setup (${process.platform}, Node ${process.version})`);

  await runStep(1, "Node version", stepNodeVersion);
  await runStep(2, "Data/backup/archive/log directories", stepDirs);
  await runStep(3, "Seeded database", stepSeededDb);
  await runStep(4, "Backup destination", stepBackupDir);
  await runStep(5, "Printers", stepPrinters);
  await runStep(6, "Autostart", stepAutostart);
  await runStep(7, "Desktop shortcuts", stepShortcuts);
  await runStep(8, "Smoke test (health, print, backup, restore)", stepSmokeTest);

  const { backupsDir } = require("../src/backupOps");
  const { db } = require("../src/db");
  const printerRow = db.prepare("SELECT value FROM settings WHERE key = 'printer_name'").get();

  console.log("\n" + "=".repeat(60));
  console.log("Step 9 — Summary");
  console.log(`  Desk:       http://${HOST}:${PORT}/`);
  console.log(`  Data:       ${resolveDataDir()}`);
  console.log(`  Backups:    ${backupsDir()}`);
  console.log(`  Printer:    ${printerRow && printerRow.value ? printerRow.value : "system default (none chosen yet)"}`);
  const failed = results.filter((r) => !r.ok);
  console.log(`  Result:     ${failed.length ? `${failed.length} of ${results.length} step(s) need attention (see FAIL lines above)` : `all ${results.length} steps passed`}`);
  console.log("=".repeat(60));

  db.close();
  if (failed.length) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error("setup failed unexpectedly:", err);
    process.exitCode = 1;
  });
}

module.exports = { main };
