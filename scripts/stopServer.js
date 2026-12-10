"use strict";
// Stops a running supervisor + its server child, wherever it was started
// from (Startup-folder autostart, scripts/startServer.js, or a manual
// `node scripts/supervisor.js`). Used by the "Restart Counter Desk" desktop
// shortcut and by anyone stopping the app by hand. Killing only the server
// pid would just let the supervisor bring it straight back — both have to
// be stopped, which is why both pid files exist.
//
// Stops the SUPERVISOR before the server — deliberately the reverse of the
// server-then-supervisor order this file used before 15 Aug 2026. Killing
// the server first, while the supervisor is still alive, races the
// supervisor's own respawn (scripts/supervisor.js's spawnServer(), on its
// exit handler): a new server can start and overwrite server.pid between
// this file reading the old pid and confirming it dead, orphaning the new
// one the moment this file unlinks what it thinks is a now-stale file.
// Killing the supervisor first means nothing is left to arm a respawn.
//
// A kill that doesn't actually finish is reported, not retried — taskkill
// /T /F is already forceful, so a survivor means something a human needs
// to look at, not another automatic attempt. Its pid file is left in place
// specifically so that human can still find it (see the project notes' restart-
// tooling note and the 14 Aug 2026 orphaned-server incident this replaces).
const fs = require("fs");
const path = require("path");
const { resolveDataDir } = require("./lib/dataDir");
const { isAlive, killPidAndConfirm } = require("./lib/killPid");

const LOG_DIR = path.join(resolveDataDir(), "logs");
const SUPERVISOR_PID_FILE = path.join(LOG_DIR, "supervisor.pid");
const SERVER_PID_FILE = path.join(LOG_DIR, "server.pid");
const KILL_TIMEOUT_MS = 5000;

function readPid(file) {
  try {
    const n = Number(fs.readFileSync(file, "utf8").trim());
    return isFinite(n) && n > 0 ? n : null;
  } catch (err) {
    return null;
  }
}

function unlinkQuiet(file) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    // Already gone.
  }
}

// Stops one tracked process and only removes its pid file once death is
// actually confirmed — never on the assumption that the kill call worked.
async function stopOne(pid, label, pidFile) {
  if (!pid || !isAlive(pid)) {
    unlinkQuiet(pidFile);
    return { label, pid, stopped: false, survived: false, message: `no running ${label} found` };
  }
  const died = await killPidAndConfirm(pid, { timeoutMs: KILL_TIMEOUT_MS });
  if (died) {
    unlinkQuiet(pidFile);
    return { label, pid, stopped: true, survived: false, message: `stopped ${label} (pid ${pid})` };
  }
  // Left alive on purpose — do NOT unlink the pid file here.
  return {
    label,
    pid,
    stopped: false,
    survived: true,
    message: `FAILED to stop ${label} (pid ${pid}) — still running after ${KILL_TIMEOUT_MS}ms`,
  };
}

async function stopServer() {
  const serverPid = readPid(SERVER_PID_FILE);
  const supervisorPid = readPid(SUPERVISOR_PID_FILE);

  const supervisorResult = await stopOne(supervisorPid, "supervisor", SUPERVISOR_PID_FILE);
  const serverResult = await stopOne(serverPid, "server", SERVER_PID_FILE);

  const survivors = [supervisorResult, serverResult]
    .filter((r) => r.survived)
    .map((r) => ({ label: r.label, pid: r.pid }));

  return {
    ok: survivors.length === 0,
    results: [supervisorResult.message, serverResult.message],
    survivors,
    supervisorSurvived: supervisorResult.survived,
  };
}

if (require.main === module) {
  stopServer().then((outcome) => {
    outcome.results.forEach((r) => console.log(r));
    if (!outcome.ok) {
      console.error(`stopServer: ${outcome.survivors.length} process(es) still running — pid files left in place`);
      process.exitCode = 1;
    }
  });
}

module.exports = { stopServer };
