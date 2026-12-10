"use strict";
// Launches the supervisor (scripts/supervisor.js) detached, so it keeps
// running after this script's own process exits — used by the "Restart
// Counter Desk" desktop shortcut (stop, then start fresh) and by
// installAutostart() on Windows, whose hidden .vbs launcher invokes this
// instead of src/server.js directly so a crash gets the supervisor's
// respawn behaviour from the very first boot.
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");

function startServer() {
  // windowsHide matters specifically here: this spawn is detached (so it
  // survives this script's own exit), and detached + no windowsHide is the
  // combination that actually allocates a new, visible console window for a
  // console-subsystem executable like node.exe on Windows — found for real
  // 14 Aug 2026 via the "Restart Counter Desk" shortcut, which goes through
  // this exact call and left a console on screen. installAutostart()'s own
  // hidden .vbs launches supervisor.js directly (no detached Node hop in
  // between), which is why autostart never showed the same symptom.
  const child = spawn(process.execPath, [path.join(ROOT, "scripts", "supervisor.js")], {
    cwd: ROOT,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  return child.pid;
}

if (require.main === module) {
  const pid = startServer();
  console.log(`supervisor launched (pid ${pid})`);
}

module.exports = { startServer };
