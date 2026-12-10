"use strict";
const fs = require("fs");
const path = require("path");
const { DATA_DIR } = require("./db");

// The in-app restart (Phase 9). This module owns two things and nothing else:
// whether this process is in a position to restart itself, and the sequence by
// which it ends. It reads one file and writes nothing.
//
// THE MECHANISM, and why it is this one. scripts/supervisor.js spawns
// src/server.js as a direct child and its child.on("exit") handler respawns it
// unconditionally unless its own `stopping` flag is set -- and that flag is set
// only by SIGINT/SIGTERM to the supervisor itself. So a plain process.exit(0)
// here is already a fully supported restart path that existed before this
// module did. The server ends; the supervisor brings a new one back after its
// respawn delay (3s base, doubling to a 60s cap on repeat failures, reset to
// base by any run that stayed up longer than STABLE_UPTIME_MS).
//
// The alternative -- spawning scripts/restartServer.js from here -- was
// rejected for two reasons. It would create a SECOND supervisor, and two
// supervisors is precisely the 14 Aug 2026 orphan incident. And it would kill
// its own executor: scripts/lib/killPid.js uses `taskkill /PID <pid> /T /F`,
// and /T takes the whole process tree, in which a process spawned from here
// sits. This path creates no new supervisor at all.
//
// THE EXIT CODE IS 0 AND THAT IS NOT COSMETIC. src/healthReport.js's
// parseSupervisorLog() classifies exits as unexpected with
// `code !== "0"`, so a deliberate restart appears in the nightly email under
// "Restarts today" and NOT under "Unexpected stops today". Exiting non-zero
// would report every restart to the health-report recipients as a crash.
//
// NOTHING IS WRITTEN TO ops_log. src/opsLog.js whitelists five kinds and
// ops_log.kind carries a CHECK constraint (migrations 005/006/007), so a
// 'restart' kind would need a migration; this phase has none, and
// scripts/supervisor.js already records every start and stop in supervisor.log.

const SUPERVISOR_PID_FILE = path.join(DATA_DIR, "logs", "supervisor.pid");

// The response must reach the socket before the process dies. 'finish' means
// the last chunk was handed to the socket; the short delay after it is for the
// kernel buffer, which on loopback is effectively instant. The fallback exists
// for the case where 'finish' never arrives at all -- a client that aborted --
// because by the time either timer is armed the caller has already been told
// the restart is happening, and a process that then declines to die would be a
// button that silently does nothing.
const EXIT_DELAY_MS = 250;
const EXIT_FALLBACK_MS = 2000;

// A DELIBERATE, DOCUMENTED DUPLICATE of scripts/stopServer.js's readPid() and
// scripts/lib/killPid.js's isAlive(). They cannot be one function in either
// direction: nothing in src/ may require anything from scripts/, and
// scripts/ requiring this module would pull in ./db, which opens a
// better-sqlite3 handle on the live database -- exactly what
// scripts/lib/dataDir.js exists to avoid, and for the reason written in its
// own comment. That file documents the same duplication for DATA_DIR itself.
//
// One deliberate difference from stopServer.js's copy: Number.isInteger rather
// than isFinite, because a process id is a whole number and isFinite would
// accept 3.5. Stricter here is correct; the two are not required to agree
// beyond both rejecting what is not a usable pid.
function readSupervisorPid() {
  try {
    const n = Number(fs.readFileSync(SUPERVISOR_PID_FILE, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch (err) {
    // No file, unreadable, or not a number -- all mean the same thing here:
    // there is no supervisor this process can prove it belongs to.
    return null;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return false;
  }
}

// The plain-language half. src/server.js puts this straight into a JSON error
// body, fetchJSON() throws it, and the desk screen renders it verbatim -- so
// it is operator-facing text and follows the rule for every such string in
// this codebase: plain words, no error code, no jargon, and an action the
// person reading it can actually take. The three failing cases share one
// sentence on purpose; the numbers below tell them apart for anyone
// diagnosing, and three near-identical sentences would only be noise on a
// screen.
const CANNOT_RESTART = "Counter Desk cannot restart itself right now. Ask whoever looks after this app.";

// Is this process a supervised child that can safely end itself?
//
// The test is that the pid in logs/supervisor.pid is THIS process's real OS
// parent, and that it is still running. src/server.js has recorded process.ppid
// since the 15 Aug 2026 restart-tooling hardening for exactly this comparison
// (see its PPID comment); this is the first code to actually make it.
//
// Measured on the shop laptop 30 Aug 2026, from three independent sources that
// agreed: Win32_Process reported server.js's real ParentProcessId as 7752,
// logs/supervisor.pid held 7752, and /api/health self-reported ppid 7752.
//
// The failure direction is deliberate. Anything unproven reads as unsupervised,
// which refuses the restart and leaves the app running. The cost of a wrong
// "yes" is a shop laptop serving nothing until someone reboots it; the cost of
// a wrong "no" is a button that does not appear.
function restartReadiness() {
  const pid = process.pid;
  const ppid = process.ppid;
  const supervisorPid = readSupervisorPid();
  if (supervisorPid == null) {
    return { supervised: false, reason: CANNOT_RESTART, pid, ppid, supervisorPid: null, supervisorAlive: null };
  }
  const supervisorAlive = isAlive(supervisorPid);
  const supervised = supervisorPid === ppid && supervisorAlive;
  return {
    supervised,
    reason: supervised ? null : CANNOT_RESTART,
    pid,
    ppid,
    supervisorPid,
    supervisorAlive,
  };
}

// Ends this process, once, after the response has gone out. Call only after
// responding -- it never inspects or writes the response body itself.
//
// `opts` exists so the harness can drive this without ending its own process
// and without waiting out the real timers. Production calls pass nothing.
function requestExit(res, opts) {
  const o = opts || {};
  const delayMs = o.delayMs == null ? EXIT_DELAY_MS : o.delayMs;
  const fallbackMs = o.fallbackMs == null ? EXIT_FALLBACK_MS : o.fallbackMs;
  const exit = o.exit || ((code) => process.exit(code));
  let fired = false;
  const fire = (via) => {
    if (fired) return;
    fired = true;
    exit(0, via);
  };
  res.on("finish", () => setTimeout(() => fire("finish"), delayMs));
  setTimeout(() => fire("fallback"), fallbackMs);
}

module.exports = { restartReadiness, requestExit, CANNOT_RESTART, EXIT_DELAY_MS, EXIT_FALLBACK_MS };
