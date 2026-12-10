"use strict";
const { execFileSync } = require("child_process");

// Not part of src/platform/'s fixed 7-function interface (the project notes pin
// that exact export list for the app's own printer/autostart/path concerns)
// — this is narrower, deployment-only tooling used by scripts/stopServer.js
// and scripts/supervisor.js to terminate a process by pid, cross-platform.

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// On Windows, `taskkill /PID <pid> /T /F` kills the target AND its whole
// process tree in one call — Node's own process.kill() has no equivalent
// and Windows signal delivery to another process is not reliable enough to
// depend on here. On POSIX, SIGTERM is the standard, reversible-if-wrong
// choice (the target gets a chance to clean up).
//
// Returns whether the kill mechanism actually succeeded — never a claim it
// can't back up. Before 15 Aug 2026 this swallowed every taskkill/SIGTERM
// failure in a try/catch and returned true regardless, which is what let a
// failed kill look identical to a successful one all the way up the call
// chain (see the project notes' restart-tooling note and the 14 Aug 2026 orphaned-
// server incident). A `true` here still only means the kill call itself
// went through, not that the process has exited yet — SIGTERM is a
// request, and even a successful taskkill can race the OS. A caller that
// needs the process actually gone must use killPidAndConfirm() below.
function killPid(pid) {
  if (!pid || !isAlive(pid)) return false;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
      return true;
    } catch (err) {
      // taskkill reported failure — but the process may have exited on its
      // own between the isAlive() check above and this call, which is not
      // a failure. isAlive() is the only way to tell the two apart.
      return !isAlive(pid);
    }
  }
  try {
    process.kill(pid, "SIGTERM");
    return true;
  } catch (err) {
    // Same race as above, POSIX side (or a real failure, e.g. EPERM —
    // isAlive() still tells the truth either way).
    return !isAlive(pid);
  }
}

// Kills pid, then polls isAlive() until it's confirmed gone or timeoutMs
// elapses. This is the only function in this file that can answer "did it
// actually die" — killPid() reports whether the kill mechanism ran, not
// the outcome. Returns true only once isAlive(pid) has actually gone
// false; false means the process survived the full timeout and a human
// needs to look at it (see scripts/stopServer.js, the only caller).
async function killPidAndConfirm(pid, opts) {
  const { timeoutMs = 5000, pollIntervalMs = 200 } = opts || {};
  if (!pid || !isAlive(pid)) return true;
  killPid(pid);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(pollIntervalMs);
  }
  return !isAlive(pid);
}

module.exports = { isAlive, killPid, killPidAndConfirm };
