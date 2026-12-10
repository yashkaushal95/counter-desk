"use strict";
// Windows .lnk creation via WScript.Shell — no new npm dependency (a
// windows-shortcuts-style package would need vetting for a native build,
// see the project notes), just the Windows Script Host every Windows install ships
// with. Deliberately a small standalone copy of the same-shaped helper
// private to src/platform/win.js's installAutostart() — the project notes' rule is
// that the rest of the app requires ./platform, never ./platform/win
// directly, so scripts/setup.js's desktop-shortcut step gets its own copy
// here rather than a second entry point into that module. ~30 lines,
// deliberately duplicated rather than shared.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

function vbsEscape(s) {
  return String(s).replace(/"/g, '""');
}

// FIX 5 (Aug 2026 feedback pass): cscript.exe reads a .vbs file using the
// system codepage, not UTF-8 — Node's default fs.writeFileSync encoding.
// Any non-ASCII character (the em-dash in "Counter Desk — Launcher", or in that
// shortcut's own Description property) survived into the file's bytes
// correctly but was then misread by cscript.exe and written into the .lnk
// as mojibake ("Counter Desk â€” Launcher.lnk"). Windows Script Host does
// correctly auto-detect UTF-16LE text when the file starts with a BOM, so
// writing the temp script that way — instead of plain UTF-8 — is the actual
// fix, not routing around it by avoiding non-ASCII characters (which is
// still the right call for restart-counter-desk.vbs's own popup text, since
// that file is user-visible for weeks unattended and simple hyphens read
// fine either way — but this shared helper is what actually creates the
// three Desktop shortcuts, so it needs the real fix).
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
      // Best-effort temp-file cleanup — not worth failing the caller over.
    }
  }
}

// Creates (or overwrites) a .lnk shortcut. `args` is a single pre-built
// command-line string (the caller is responsible for quoting any piece that
// might contain spaces).
function createShortcut({ linkPath, targetPath, args = "", description = "", workingDir = "" }) {
  const lines = [
    'Set oWS = WScript.CreateObject("WScript.Shell")',
    `Set oLink = oWS.CreateShortcut("${vbsEscape(linkPath)}")`,
    `oLink.TargetPath = "${vbsEscape(targetPath)}"`,
  ];
  if (args) lines.push(`oLink.Arguments = "${vbsEscape(args)}"`);
  if (workingDir) lines.push(`oLink.WorkingDirectory = "${vbsEscape(workingDir)}"`);
  if (description) lines.push(`oLink.Description = "${vbsEscape(description)}"`);
  lines.push("oLink.WindowStyle = 1");
  lines.push("oLink.Save");
  runVbsSync(lines);
}

module.exports = { createShortcut, vbsEscape, runVbsSync };
