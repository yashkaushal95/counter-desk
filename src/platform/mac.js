"use strict";
const os = require("os");
const fs = require("fs");
const path = require("path");
const { execFile, execFileSync } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);

// PLATFORM_ADDENDUM.md section 1: data location on macOS is ~/CounterDesk,
// built with path.join + os.homedir() rather than a literal "~" (which the
// shell expands but Node does not).
function defaultDataDir() {
  return path.join(os.homedir(), "CounterDesk");
}

// Off-machine backup destination: iCloud Drive if it's present on this Mac,
// else alongside the data dir. iCloud Drive's root is a fixed, well-known
// path when "Desktop & Documents" / iCloud Drive is enabled.
function defaultBackupDir() {
  const icloudRoot = path.join(
    os.homedir(),
    "Library",
    "Mobile Documents",
    "com~apple~CloudDocs"
  );
  if (fs.existsSync(icloudRoot)) {
    return path.join(icloudRoot, "CounterDesk", "Backups");
  }
  return path.join(defaultDataDir(), "Backups");
}

// Parses one "printer NAME ...status text..." line from lpstat's output.
// Real observed shapes (macOS/CUPS):
//   "printer NAME is idle.  enabled since <date>"
//   "printer NAME now printing NAME-1.  enabled since <date>"
//   "printer NAME disabled since <date> -"
// online is true unless the line says "disabled" — "is idle"/"now printing"
// both mean the queue itself is up, which is the online/offline distinction
// the UI actually needs (a job queued behind another isn't "offline").
function parsePrinterLine(line) {
  const m = /^printer\s+(\S+)\s+(.*)$/.exec(line.trim());
  if (!m) return null;
  const rest = m[2].replace(/\.\s*$/, "");
  const online = !/\bdisabled\b/.test(rest);
  return { name: m[1], online, message: rest };
}

// Phase 5 (PLATFORM_ADDENDUM.md section 4): `lpstat -p -d` via execFile with
// an argument array, parsed into [{ name, isDefault, status }].
async function listPrinters() {
  let stdout;
  try {
    ({ stdout } = await execFileAsync("lpstat", ["-p", "-d"]));
  } catch (err) {
    // No printers configured at all: lpstat exits non-zero with "no
    // destinations added" on stderr rather than printing an empty list.
    return [];
  }
  let defaultName = null;
  const printers = [];
  for (const line of stdout.split("\n")) {
    const dm = /^system default destination:\s*(\S+)/.exec(line.trim());
    if (dm) {
      defaultName = dm[1];
      continue;
    }
    const p = parsePrinterLine(line);
    if (p) printers.push(p);
  }
  return printers.map((p) => ({
    name: p.name,
    isDefault: p.name === defaultName,
    status: p.online ? "idle" : "disabled",
  }));
}

// Phase 5: `lp -d <queue> -o media=A4|A5 -o fit-to-page` via execFile with
// an argument array (queue names contain spaces — never build a shell string).
//
// `onStage` matches win.js's printPdf() signature (Aug 2026 feedback pass —
// offline detection fix), but this implementation does not do the same
// post-submission queue verification: CUPS's `lp` has the identical
// fire-and-forget weakness (a job for a disabled/unreachable queue is still
// accepted and returns success — see src/pdf.js's printDocument() comment,
// which is why the pre-flight printerStatus() check exists at all), so a
// real fix would need the same shape here (poll `lpstat` for the submitted
// job). Not built, because this is the dev machine, not the deployment
// target, and there is no way to test it against real hardware from here —
// per this repo's own rule (project notes: "test the Windows path on Windows,
// not by reasoning about it"), the inverse holds too. Reports a single
// honest "not implemented here" stage instead of silently doing nothing, so
// a caller logging onStage's output never mistakes macOS silence for
// confirmation.
async function printPdf(filePath, printer, paper, onStage) {
  const args = [];
  if (printer) args.push("-d", printer);
  args.push("-o", `media=${paper}`, "-o", "fit-to-page", filePath);
  await execFileAsync("lp", args);
  if (onStage) {
    onStage(
      "print_job_verify_skipped",
      "success",
      "(post-submission confirmation not implemented on macOS — dev machine, see win.js)"
    );
  }
}

// Phase 5: derive online/offline + a message from `lpstat -p <queue>`.
async function printerStatus(printer) {
  if (!printer) return { online: false, message: "no printer selected" };
  try {
    const { stdout } = await execFileAsync("lpstat", ["-p", printer]);
    const line = stdout.split("\n").find((l) => l.trim().startsWith("printer "));
    const parsed = line && parsePrinterLine(line);
    if (!parsed) return { online: false, message: "unknown printer status" };
    return { online: parsed.online, message: parsed.message };
  } catch (err) {
    const msg = ((err && err.stderr) || (err && err.message) || "").trim();
    return { online: false, message: msg || "printer not found" };
  }
}

// PLATFORM_ADDENDUM.md section 5/7: a launchd agent in
// ~/Library/LaunchAgents, RunAtLoad + KeepAlive. Points at
// scripts/supervisor.js (not src/server.js directly) so the same tested
// crash-recovery logic runs on both platforms — launchd's own KeepAlive is
// then just an extra outer layer in case the supervisor process itself ever
// dies, not the only thing standing between a crash and a dead counter.
const REPO_ROOT = path.join(__dirname, "..", "..");
const PLIST_LABEL = "com.counterdesk.app";

function plistPath() {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${PLIST_LABEL}.plist`);
}

function installAutostart(_opts) {
  const logDir = path.join(defaultDataDir(), "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const supervisorScript = path.join(REPO_ROOT, "scripts", "supervisor.js");

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${supervisorScript}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${path.join(logDir, "launchd.out.log")}</string>
  <key>StandardErrorPath</key><string>${path.join(logDir, "launchd.err.log")}</string>
</dict>
</plist>
`;

  const dest = plistPath();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, plist);

  // Unload first (ignoring failure — it simply isn't loaded yet on a first
  // install) so re-running this after an edit doesn't hit "already loaded".
  try {
    execFileSync("launchctl", ["unload", "-w", dest]);
  } catch (err) {
    // Not loaded yet — expected on a first install.
  }
  execFileSync("launchctl", ["load", "-w", dest]);

  return {
    ok: true,
    instructions: `Loaded as a launchd agent (${dest}). To remove it, call uninstallAutostart(), or run: launchctl unload -w "${dest}"`,
  };
}

function uninstallAutostart() {
  const dest = plistPath();
  try {
    execFileSync("launchctl", ["unload", "-w", dest]);
  } catch (err) {
    // Already not loaded.
  }
  try {
    fs.unlinkSync(dest);
  } catch (err) {
    // Already absent.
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
