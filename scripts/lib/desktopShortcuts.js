"use strict";
// The two desktop shortcuts (Phase 6 spec, section 3, minus the counter
// shortcut removed in Phase 3, 20 Aug 2026): "Counter Desk" (the desk
// screen) and "Restart Counter Desk" — stop whatever's running, start
// fresh, close itself. Windows is the real deployment target; the macOS
// branch exists so the same flow is exercisable on the dev machine.
const fs = require("fs");
const os = require("os");
const path = require("path");

const REPO_ROOT = path.join(__dirname, "..", "..");

function findChromeWindows() {
  const candidates = [
    path.join(process.env["ProgramFiles"] || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe") : null,
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function createWindowsShortcuts({ host, port }) {
  const { createShortcut, vbsEscape } = require("./winShortcut");
  const platform = require("../../src/platform");
  const autostartDir = path.join(platform.defaultDataDir(), "autostart");
  fs.mkdirSync(autostartDir, { recursive: true });

  const desktop = path.join(os.homedir(), "Desktop");
  const results = [];
  const chrome = findChromeWindows();

  if (chrome) {
    createShortcut({
      linkPath: path.join(desktop, "Counter Desk.lnk"),
      targetPath: chrome,
      args: `--app=http://${host}:${port}/`,
      description: "Counter Desk — desk screen",
    });
    results.push({ ok: true, name: "Counter Desk", detail: chrome });
  } else {
    const error = "Chrome not found in the usual install locations (Program Files, Program Files (x86), or the per-user install path)";
    results.push({ ok: false, name: "Counter Desk", error });
  }

  // Restart shortcut does not depend on Chrome being found — always created.
  // scripts/restartServer.js does the real work (stop, fresh start, poll
  // /api/health) and exits 0/non-zero; this VBS just runs it hidden and
  // WAITS (sh.Run's third arg True), so its return value is that exit code
  // — the popup shown is decided by whether the server actually came back,
  // not a fixed timer. Deliberately plain hyphens, not an em-dash, in every
  // string below, even though winShortcut.js's runVbsSync() no longer
  // mangles non-ASCII characters (FIX 5, Aug 2026 feedback pass — it now
  // writes its temp .vbs as UTF-16LE with a BOM, which cscript.exe reads
  // correctly regardless of system codepage). This file is written directly
  // via fs.writeFileSync below, not through that helper, so it doesn't
  // inherit the fix — and there's still no reason to add an em-dash to a
  // popup a non-technical user reads unattended when a plain hyphen says
  // the same thing.
  const restartVbsPath = path.join(autostartDir, "restart-counter-desk.vbs");
  const restartCmd = `"${process.execPath}" "${path.join(REPO_ROOT, "scripts", "restartServer.js")}"`;
  const vbsLines = [
    'Set sh = CreateObject("WScript.Shell")',
    'sh.Popup "Restarting Counter Desk" & Chr(10) & "This can take up to 30 seconds...", 2, "Counter Desk", 64',
    `result = sh.Run("${vbsEscape(restartCmd)}", 0, True)`,
    "If result = 0 Then",
    '  sh.Popup "Counter Desk restarted" & Chr(10) & "It is running normally.", 3, "Counter Desk", 64',
    "Else",
    '  sh.Popup "Counter Desk did NOT restart" & Chr(10) & "Ask for help, or check supervisor.log in the logs folder.", 0, "Counter Desk - Restart Failed", 16',
    "End If",
  ];
  fs.writeFileSync(restartVbsPath, vbsLines.join("\r\n"));

  const wscriptExe = path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "wscript.exe");
  createShortcut({
    linkPath: path.join(desktop, "Restart Counter Desk.lnk"),
    targetPath: wscriptExe,
    args: `//B "${restartVbsPath}"`,
    description: "Stops and restarts the Counter Desk server — use this after any update, or if something looks wrong",
  });
  results.push({ ok: true, name: "Restart Counter Desk", detail: restartVbsPath });

  return results;
}

function writeMacCommand(desktop, name, script) {
  const file = path.join(desktop, `${name}.command`);
  fs.writeFileSync(file, `#!/bin/bash\n${script}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

// Dev-machine equivalents (Phase 6 spec, section 3: "macOS gets equivalents
// via launchd for the dev machine" — extended here to the two shortcuts
// too, so the same restart/desk flow is exercisable without a
// Windows machine).
function createMacShortcuts({ host, port }) {
  const desktop = path.join(os.homedir(), "Desktop");
  const results = [];

  writeMacCommand(desktop, "Counter Desk", `open -a "Google Chrome" --args --app=http://${host}:${port}/\nexit 0`);
  results.push({ ok: true, name: "Counter Desk" });

  const stopCmd = `"${process.execPath}" "${path.join(REPO_ROOT, "scripts", "stopServer.js")}"`;
  const startCmd = `"${process.execPath}" "${path.join(REPO_ROOT, "scripts", "startServer.js")}"`;
  writeMacCommand(
    desktop,
    "Restart Counter Desk",
    [
      'echo "Restarting Counter Desk..."',
      stopCmd,
      startCmd,
      'echo "Done. This window will close in a moment."',
      "sleep 2",
      "osascript -e 'tell application \"Terminal\" to close first window' >/dev/null 2>&1 &",
      "exit 0",
    ].join("\n")
  );
  results.push({ ok: true, name: "Restart Counter Desk" });

  return results;
}

function createDesktopShortcuts({ host = "127.0.0.1", port = 4173 } = {}) {
  if (process.platform === "win32") return createWindowsShortcuts({ host, port });
  if (process.platform === "darwin") return createMacShortcuts({ host, port });
  return [{ ok: false, name: "desktop shortcuts", error: `no desktop-shortcut support for platform "${process.platform}"` }];
}

module.exports = { createDesktopShortcuts };
