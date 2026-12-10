"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, execFileSync } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);
// pdf-to-printer bundles SumatraPDF and drives it with its own argument
// array internally (never a shell string) — safe to require at module load
// since this file is only ever require()'d on win32 (see index.js).
const { print: printViaSumatra } = require("pdf-to-printer");

// PLATFORM_ADDENDUM.md section 1: data location on Windows is
// %LOCALAPPDATA%\CounterDesk. LOCALAPPDATA is set by Windows itself; the
// USERPROFILE fallback only matters if a script strips it, which shouldn't
// happen in practice.
function defaultDataDir() {
  const base =
    process.env.LOCALAPPDATA ||
    path.join(process.env.USERPROFILE || "C:\\Users\\Default", "AppData", "Local");
  return path.join(base, "CounterDesk");
}

// Off-machine backup destination: OneDrive if the OneDrive client has set
// its env var (true on most Windows laptops, already signed in), else
// alongside the data dir.
function defaultBackupDir() {
  const oneDrive =
    process.env.OneDrive || process.env.OneDriveConsumer || process.env.OneDriveCommercial;
  if (oneDrive) {
    return path.join(oneDrive, "CounterDesk", "Backups");
  }
  return path.join(defaultDataDir(), "Backups");
}

// Races `promise` against a timer without cancelling it — there is no
// cancellation token for either PowerShell or SumatraPDF, so the loser just
// keeps running unobserved. A no-op .catch() is attached to `promise` up
// front regardless of which side wins the race: Node 24 terminates the
// whole process on an unhandled rejection, and without this, a promise that
// rejects after we've already timed out on it (and moved on) would take the
// server down over a print job nobody is waiting on anymore.
function withTimeout(promise, ms, message) {
  promise.catch(() => {});
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 60s: generous for a real print job (spooling + GDI rendering on the
// LBP2900), short enough that an operator clicking print isn't left
// wondering forever. pdf-to-printer wraps SumatraPDF and does not expose
// its child process handle the way puppeteer-core exposes browser.process()
// (see src/pdf.js's closeBrowserBounded) — so unlike the browser, a wedged
// SumatraPDF cannot be killed here. This bound only frees the waiting HTTP
// request; the orphaned SumatraPDF process (and, potentially, a job stuck
// in the Windows print queue) is left running. Deliberate trade: the
// operator gets an answer within 60s either way, at the cost of a possible
// stray process — better than the request hanging indefinitely the way the
// 12 Aug incident did.
const PRINT_TIMEOUT_MS = 60000;

// Phase 5 (PLATFORM_ADDENDUM.md section 4): the pdf-to-printer package
// (bundles SumatraPDF, no installer, no admin rights). Options are passed as
// a plain object — pdf-to-printer builds its own SumatraPDF argument array
// internally, so a printer name containing spaces never touches a shell
// string here either.
//
// Offline-detection fix (Aug 2026 feedback pass). SumatraPDF resolving here
// only proves the job reached the Windows spooler, not that it reached
// paper — confirmed from a real incident: printerStatus()'s pre-flight
// check (below) read Get-Printer's PrinterStatus as an unrecognised/falsy
// value for a physically disconnected USB printer and defaulted it to
// "online" (a reasonable default for a genuinely-unknown status, wrong for
// this one), then this call resolved normally because the spooler happily
// accepted the job regardless — 14 "printed successfully" results, 0 sheets
// of paper, 14 jobs left sitting in the Canon queue. A pre-flight check
// fundamentally cannot tell whether a USB cable is plugged in, so the fix
// verifies *after* submission instead: confirmPrintJob() below polls the
// real print queue, bounded, and this function now throws if it can't
// confirm the job actually left the queue — same throw-on-failure contract
// this function already had, so the caller (src/pdf.js) needed no control-
// flow changes. Skipped entirely when no specific printer was chosen (same
// precedent as printerStatus()'s own pre-flight: a blank/system-default
// selection can't be matched to a physical printer's queue). `onStage`
// is optional — src/pdf.js passes a closure that turns each stage into a
// doc-correlated ops_log row, matching every other stage in that file; this
// module has no document/ops_log concept of its own, so it only reports
// through the callback rather than logging anything directly.
async function printPdf(filePath, printer, paper, onStage) {
  const report = onStage || function () {};
  const options = { paperSize: paper, scale: "fit", silent: true };
  if (printer) options.printer = printer;

  let beforeJobIds = new Set();
  if (printer) {
    // Couldn't snapshot the live queue beforehand — confirmPrintJob() below
    // then treats any job it later finds for this printer as new, which
    // just risks mistaking an unrelated pre-existing job for this one.
    // Rare, and strictly safer than skipping verification outright.
    beforeJobIds = new Set((await listPrintJobs(printer).catch(() => [])).map((j) => j.Id));
  }
  // 2s of slack before "now", not the instant before submission — cheap
  // insurance against any clock/logging latency between this process and
  // the print service's own event timestamps, and safe to be a little
  // generous with in a single-operator shop that isn't printing multiple
  // documents within a couple of seconds of each other under real use.
  const sinceMs = Date.now() - 2000;

  await withTimeout(
    printViaSumatra(filePath, options),
    PRINT_TIMEOUT_MS,
    `print job timed out after ${PRINT_TIMEOUT_MS}ms (SumatraPDF may still be running)`
  );

  if (!printer) {
    report("print_job_verify_skipped", "success", "(no printer selected)");
    return;
  }

  report("print_job_verifying", "success", `printer=${printer}`);
  const result = await confirmPrintJob(printer, beforeJobIds, sinceMs);
  if (!result.confirmed) {
    report("print_job_not_confirmed", "error", result.detail);
    throw new Error(`print job did not complete — ${result.detail}`);
  }
  report("print_job_confirmed", "success", result.detail);
}

// Fixed PowerShell script text, no interpolation of any request- or
// settings-supplied value (the printer name picked in Setup never appears in
// this string) — Get-Printer | ConvertTo-Json via execFile with an argument
// array, per PLATFORM_ADDENDUM.md section 4. Not the deprecated `wmic`.
// `-InputObject` (rather than piping into ConvertTo-Json) is deliberate:
// piped output is enumerated per-item, so ConvertTo-Json emits a bare object
// instead of a one-element array when there's exactly one printer; wrapping
// in @(...) and passing via -InputObject keeps the shape a JSON array for
// 0, 1 or many printers, so the Node side never needs a special case.
const LIST_PRINTERS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$defaultName = (Get-CimInstance Win32_Printer -Filter 'Default=True').Name
$printers = @(Get-Printer | Select-Object Name, PrinterStatus, @{n='IsDefault';e={$_.Name -eq $defaultName}})
ConvertTo-Json -InputObject $printers -Depth 3
`;

// PrinterStatus values observed from the PrintManagement module span far
// more than "Normal" (Paused, PaperOut, PaperJam, DoorOpen, Offline, Error,
// NotAvailable, UserInterventionRequired, OutOfMemory, ...). Treat the known
// not-working states as offline and default to online for anything else
// (including ordinary busy/processing states) — this indicator is advisory,
// shown before the operator clicks print; the print flow itself always
// writes the PDF and reports a real failure regardless of what this said.
const OFFLINE_STATUSES = new Set([
  "Offline", "Error", "NotAvailable", "PaperJam", "PaperOut", "DoorOpen",
  "UserInterventionRequired", "OutOfMemory", "PaperProblem", "OutputBinFull",
  "ServerUnknown",
]);

// timeout: 10000 — a hung/wedged powershell.exe must not hang this call
// forever; which stage actually stuck in the 12 Aug incident was never
// established (the server was restarted before it could be diagnosed — see
// the project notes), so every previously-unbounded await in the print path,
// including this one, gets a bound rather than just the one guessed most
// likely. execFile kills the child itself and rejects on timeout;
// windowsHide keeps a console window from flashing up for what's meant to
// be a silent background check. Every caller (listPrinters(),
// printerStatus()) already wraps this in its own try/catch and converts a
// rejection into an empty list / an "offline" result, so a timeout here
// surfaces as a clean, existing failure mode rather than a new one.
const POWERSHELL_TIMEOUT_MS = 10000;

async function runPowerShellJson(script) {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true }
  );
  const trimmed = (stdout || "").trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

// Phase 5: PowerShell `Get-Printer | ConvertTo-Json` via execFile with an
// argument array — not the deprecated `wmic`.
async function listPrinters() {
  let rows;
  try {
    rows = await runPowerShellJson(LIST_PRINTERS_SCRIPT);
  } catch (err) {
    return [];
  }
  return rows.map((r) => ({
    name: r.Name,
    isDefault: !!r.IsDefault,
    status: r.PrinterStatus || "Unknown",
  }));
}

// Derived from the same fixed, parameter-less listing script rather than a
// second PowerShell invocation built with the printer name spliced in — the
// printer name is settings-supplied (chosen in Setup, not request input),
// but this sidesteps entirely needing to reason about how powershell.exe's
// -Command argument-binding treats trailing parameters, which is not
// something that can be verified without the actual shop laptop.
async function printerStatus(printer) {
  if (!printer) return { online: false, message: "no printer selected" };
  let rows;
  try {
    rows = await runPowerShellJson(LIST_PRINTERS_SCRIPT);
  } catch (err) {
    return { online: false, message: (err && err.message) || "could not query printers" };
  }
  const row = rows.find((r) => r.Name === printer);
  if (!row) return { online: false, message: "printer not found" };
  const status = row.PrinterStatus || "Unknown";
  return { online: !OFFLINE_STATUSES.has(status), message: status };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Same fixed, parameter-less pattern as LIST_PRINTERS_SCRIPT and the same
// reasoning: Get-PrintJob needs a -PrinterName (or piped -PrinterObject),
// but piping every printer into it sidesteps ever having to splice a
// printer name into the script text or reason about -Command's trailing-
// argument binding — filtered by printer name client-side in
// listPrintJobs() below instead.
const LIST_PRINT_JOBS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$jobs = @(Get-Printer | Get-PrintJob | Select-Object Id, PrinterName, JobStatus, DocumentName)
ConvertTo-Json -InputObject $jobs -Depth 3
`;

async function listPrintJobs(printer) {
  const rows = await runPowerShellJson(LIST_PRINT_JOBS_SCRIPT);
  return rows.filter((r) => r.PrinterName === printer);
}

// Confirmed empirically on the real shop laptop (13 Aug 2026, while building
// this fix) that Get-PrintJob is the wrong primary signal for this specific
// printer: the Windows Print Service event log showed the Canon LBP2900
// spooling-to-printed lifecycle for a 1-page job completing in well under a
// second, while a single powershell.exe round trip to query the live queue
// costs ~900ms on this machine — so a job can spool, print and clear the
// live queue entirely *between* two polls, no matter how tightly this polls.
// The first version of this fix polled Get-PrintJob alone and, tested for
// real, took the full 30s bound on a genuinely successful print because it
// never once caught the job while it existed.
//
// The event log doesn't have that race: once Windows logs event 307 ("...
// was printed on <printer>...") for a job, that record does not disappear
// between polls the way a live queue entry does. That makes it the primary
// success signal below. Get-PrintJob is kept as the secondary signal — not
// for catching a fast success, but for the failure case, where a job stuck
// behind a disconnected printer sits in the live queue for as long as
// anyone keeps checking, so the same race that defeats it for a fast
// success does not apply.
//
// Matched by TIMESTAMP, not by the event's own "Document N" job id, and
// this was not a style choice — the first version of this fix compared job
// ids and, tested for real on this machine, failed a genuinely successful
// print: a job id from *4 hours earlier the same day* ("Document 15") was
// still the highest one this printer's event history had ever recorded,
// outranking the actually-current, actually-successful job ("Document 6")
// printed moments before. A printer's per-queue job-id counter is reset by
// things like a spooler restart — it is not a stable, always-increasing
// value across an event log's whole retained history, only within one
// unbroken run of the queue. A timestamp has no such reset.
//
// PowerShell's ConvertTo-Json serialises a [DateTime] as the legacy WCF
// "/Date(<epoch-ms>)/" string, not ISO-8601 — confirmed directly against
// this PowerShell version (5.1) rather than assumed, since guessing wrong
// here would silently break every comparison the same way the job-id
// version did.
const RECENT_PRINTED_EVENTS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$events = @(Get-WinEvent -LogName "Microsoft-Windows-PrintService/Operational" -MaxEvents 50 |
  Where-Object { $_.Id -eq 307 } |
  Select-Object TimeCreated, Message)
ConvertTo-Json -InputObject $events -Depth 3
`;

function parseWcfDateMs(s) {
  const m = /\/Date\((\d+)\)\//.exec(s || "");
  return m ? Number(m[1]) : null;
}

// True if a "was printed" event for this printer was logged at or after
// sinceMs (a Date.now()-style epoch-ms timestamp, captured just before this
// job was submitted).
async function printedSince(printer, sinceMs) {
  const rows = await runPowerShellJson(RECENT_PRINTED_EVENTS_SCRIPT);
  for (const r of rows) {
    if (!r.Message || !r.Message.includes(printer)) continue;
    const ms = parseWcfDateMs(r.TimeCreated);
    if (ms !== null && ms >= sinceMs) return true;
  }
  return false;
}

// Bounded post-submission confirmation (Aug 2026 feedback pass — offline
// detection fix, see printPdf() above for the full incident and the two
// comments above for why this checks the event log rather than trusting
// either a status value or the live queue's presence/absence alone — that
// PrinterStatus-trusting shortcut is exactly the mistake that let the
// original bug through (Get-Printer's PrinterStatus coming back
// falsy/unrecognised and being read as "fine"; confirmed on this machine
// that it reads back numeric 0 — falsy — for this printer even when it's
// connected and idle, so it cannot be made to carry more meaning than it
// already does). Every path below is either a positive "printed" event or a
// job visibly still stuck in the queue — never an absence of evidence.
const PRINT_CONFIRM_TIMEOUT_MS = 30000;
const PRINT_CONFIRM_POLL_MS = 300;
const BAD_JOB_STATUS_PATTERN = /error|offline|blocked|paper[\s_-]?out|jam|intervention|deleting/i;

async function confirmPrintJob(printer, beforeJobIds, sinceMs) {
  const deadline = Date.now() + PRINT_CONFIRM_TIMEOUT_MS;
  let sawJob = false;

  while (Date.now() < deadline) {
    const [printed, jobs] = await Promise.all([
      printedSince(printer, sinceMs).catch(() => false),
      listPrintJobs(printer).catch(() => null),
    ]);

    if (printed) {
      return { confirmed: true, detail: "printed (confirmed via the Windows print event log)" };
    }

    if (jobs !== null) {
      const mine = jobs.filter((j) => !beforeJobIds.has(j.Id));
      if (mine.length > 0) {
        sawJob = true;
        const bad = mine.find((j) => BAD_JOB_STATUS_PATTERN.test(String(j.JobStatus)));
        if (bad) return { confirmed: false, detail: `job status: ${bad.JobStatus} (job ${bad.Id})` };
      }
    }

    await sleep(PRINT_CONFIRM_POLL_MS);
  }

  if (sawJob) {
    return { confirmed: false, detail: `job still in the print queue after ${PRINT_CONFIRM_TIMEOUT_MS}ms, no completion event seen` };
  }
  return { confirmed: false, detail: `no completion event and no job observed in the queue after ${PRINT_CONFIRM_TIMEOUT_MS}ms` };
}

// PLATFORM_ADDENDUM.md section 5/7: a hidden .vbs launcher plus a shortcut
// in the Startup folder (shell:startup). No admin rights, no Task Scheduler.
// These two small VBS helpers are private to this file rather than shared
// through src/platform/index.js — the project notes' rule is that the rest of the
// app requires ./platform, never ./platform/win directly; scripts/setup.js
// needs the same "generate a .lnk via WScript.Shell" capability for the
// two desktop shortcuts, which live in scripts/lib/winShortcut.js as a
// small, deliberately duplicated copy rather than a second entry point into
// this module.
const REPO_ROOT = path.join(__dirname, "..", "..");

function vbsEscape(s) {
  return String(s).replace(/"/g, '""');
}

// Runs a generated VBScript through cscript.exe (not wscript.exe — cscript
// is the console-mode host, so this call can complete synchronously and
// report a real error) and always cleans up the temp file.
//
// Written as UTF-16LE with a BOM, not plain UTF-8 (Node's fs.writeFileSync
// default) — cscript.exe reads a script using the system codepage unless a
// BOM tells Windows Script Host otherwise, so any non-ASCII character in a
// future linkPath/description would otherwise come out mojibake in the
// .lnk, same bug and same fix as scripts/lib/winShortcut.js's identical
// copy of this helper (FIX 5, Aug 2026 feedback pass — that copy is what
// actually produced "Counter Desk â€” Launcher.lnk" on a real machine; this one
// is currently only a latent copy of the same bug, since installAutostart()
// doesn't pass it any non-ASCII string today, but it's the same 30 lines by
// design, so it gets the same fix).
function runVbsSync(lines) {
  const tmp = path.join(os.tmpdir(), `desk-vbs-${Date.now()}-${Math.random().toString(36).slice(2)}.vbs`);
  const bom = Buffer.from([0xff, 0xfe]);
  fs.writeFileSync(tmp, Buffer.concat([bom, Buffer.from(lines.join("\r\n"), "utf16le")]));
  try {
    execFileSync("cscript.exe", ["//nologo", tmp]);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (err) {
      // Best-effort cleanup of a temp file — not worth failing the caller over.
    }
  }
}

// Creates (or overwrites) a Windows .lnk shortcut via WScript.Shell —
// windows-shortcuts-by-npm-dependency would be one more thing to vet for a
// native build; this needs none, just the Windows Script Host that ships
// with every Windows install.
function createShortcut({ linkPath, targetPath, args = "", description = "" }) {
  const lines = [
    'Set oWS = WScript.CreateObject("WScript.Shell")',
    `Set oLink = oWS.CreateShortcut("${vbsEscape(linkPath)}")`,
    `oLink.TargetPath = "${vbsEscape(targetPath)}"`,
  ];
  if (args) lines.push(`oLink.Arguments = "${vbsEscape(args)}"`);
  if (description) lines.push(`oLink.Description = "${vbsEscape(description)}"`);
  lines.push("oLink.WindowStyle = 1");
  lines.push("oLink.Save");
  runVbsSync(lines);
}

function startupFolder() {
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || "C:\\Users\\Default", "AppData", "Roaming");
  return path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
}

function wscriptExe() {
  return path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "wscript.exe");
}

const STARTUP_LINK_NAME = "Counter Desk.lnk";

// Writes a hidden launcher .vbs into the data dir (an install-specific
// generated file, not something to track in source control — same reasoning
// as backups/archive/logs living outside the repo) that runs
// scripts/supervisor.js with WindowStyle 0, i.e. no console window ever
// appears, then points a Startup-folder shortcut at that .vbs via
// wscript.exe. supervisor.js (not src/server.js directly) is the target, so
// autostart gets the crash-recovery behaviour from the very first boot, not
// just once someone manually starts it supervised.
function installAutostart(_opts) {
  const autostartDir = path.join(defaultDataDir(), "autostart");
  fs.mkdirSync(autostartDir, { recursive: true });

  const vbsPath = path.join(autostartDir, "counter-desk-launcher.vbs");
  const supervisorScript = path.join(REPO_ROOT, "scripts", "supervisor.js");
  const runCmd = `"${process.execPath}" "${supervisorScript}"`;
  fs.writeFileSync(
    vbsPath,
    `Set sh = CreateObject("WScript.Shell")\r\nsh.Run "${vbsEscape(runCmd)}", 0, False\r\n`
  );

  const linkPath = path.join(startupFolder(), STARTUP_LINK_NAME);
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  createShortcut({
    linkPath,
    targetPath: wscriptExe(),
    args: `//B "${vbsPath}"`,
    description: "Starts the Counter Desk server hidden, with automatic crash recovery",
  });

  return {
    ok: true,
    instructions:
      `A shortcut was placed in the Startup folder that silently launches the server (with automatic ` +
      `crash recovery) whenever this Windows account logs in: "${linkPath}". To remove it, delete that ` +
      `file or call uninstallAutostart().`,
  };
}

function uninstallAutostart() {
  const linkPath = path.join(startupFolder(), STARTUP_LINK_NAME);
  try {
    fs.unlinkSync(linkPath);
  } catch (err) {
    // Already absent — uninstalling something not installed is a success,
    // not an error.
  }
  return { ok: true };
}

module.exports = {
  listPrinters,
  printPdf,
  printerStatus,
  installAutostart,
  uninstallAutostart,
  defaultDataDir,
  defaultBackupDir,
};
