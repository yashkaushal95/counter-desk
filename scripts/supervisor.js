"use strict";
// The crash-recovery core (Phase 6 spec, section 2). Spawns src/server.js
// and, whenever it exits for any reason — crash, unhandled rejection, a
// Windows update killing it, anything — relaunches it after a short delay.
// This is the process the Windows Startup-folder shortcut's hidden .vbs
// launches (via scripts/startServer.js), and it's what scripts/stopServer.js
// has to stop explicitly — killing just the server child would only let
// this process bring it straight back, which is the point.
//
// Deliberately plain Node rather than a batch-file loop: the same file runs
// unchanged on macOS (useful for the crash-recovery gate below, which is
// actually testable on this Mac) and on Windows, with real timestamped
// logging and pid tracking instead of batch-script string handling.
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { resolveDataDir } = require("./lib/dataDir");
const { fetchHealth, HOST, PORT } = require("./lib/health");

const ROOT = path.join(__dirname, "..");
const LOG_DIR = path.join(resolveDataDir(), "logs");
const LOG_FILE = path.join(LOG_DIR, "supervisor.log");
const LOG_FILE_ROTATED = path.join(LOG_DIR, "supervisor.log.1");
const SUPERVISOR_PID_FILE = path.join(LOG_DIR, "supervisor.pid");
const SERVER_PID_FILE = path.join(LOG_DIR, "server.pid");
const MAX_LOG_BYTES = 2 * 1024 * 1024; // 2MB — rotate to a single .1 backup past this

// Respawn backoff: base 3s, doubling on each quick failure, capped at 60s
// — a flat 3s retry is what produced hours of EADDRINUSE crash-loop churn
// on 14 Aug 2026 (see the project notes' restart-tooling note). Never gives up —
// a transient cause (a Windows update, a momentary port conflict) should
// still self-heal, just without hammering the machine while it does.
const BASE_RESPAWN_DELAY_MS = 3000;
const MAX_RESPAWN_DELAY_MS = 60000;
// A child that stays up at least this long before exiting again is treated
// as having recovered — backoff resets to the base delay for the next
// attempt rather than continuing to escalate from an unrelated earlier
// crash loop. Set equal to the max backoff itself (both 60000ms) so
// "stable" can't be satisfied by merely surviving the backoff wait alone.
const STABLE_UPTIME_MS = 60000;
let respawnDelayMs = BASE_RESPAWN_DELAY_MS;

fs.mkdirSync(LOG_DIR, { recursive: true });

function rotateIfNeeded() {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size > MAX_LOG_BYTES) fs.renameSync(LOG_FILE, LOG_FILE_ROTATED);
  } catch (err) {
    // No log file yet on the very first run — nothing to rotate.
  }
}

function log(message) {
  rotateIfNeeded();
  const line = `[${new Date().toISOString()}] ${message}`;
  try {
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch (err) {
    // A log write failure must never stop the supervisor from doing its
    // actual job of keeping the server up.
  }
  console.log(line);
}

function writePid(file, pid) {
  try {
    fs.writeFileSync(file, String(pid));
  } catch (err) {
    // Best-effort — stopServer.js falls back to reporting "no running
    // process found" if this file is ever missing, which is a safe failure
    // mode (it just won't be able to stop what it can't find).
  }
}
function removePid(file) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    // Already gone.
  }
}

let stopping = false;
let child = null;

function spawnServer() {
  if (stopping) return;
  const startedAt = Date.now();
  child = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: process.env,
  });
  writePid(SERVER_PID_FILE, child.pid);
  log(`server started (pid ${child.pid})`);

  child.stdout.on("data", (d) => process.stdout.write(d));
  child.stderr.on("data", (d) => process.stderr.write(d));

  child.on("exit", (code, signal) => {
    removePid(SERVER_PID_FILE);
    const uptimeMs = Date.now() - startedAt;
    if (uptimeMs >= STABLE_UPTIME_MS) {
      // That run was healthy for a decent interval — start the next
      // attempt at the base delay rather than a stale escalated one.
      respawnDelayMs = BASE_RESPAWN_DELAY_MS;
    }
    const delay = respawnDelayMs;
    log(
      `server exited (code ${code}, signal ${signal}) after ${uptimeMs}ms` +
        (stopping ? "" : ` — restarting in ${delay}ms${delay > BASE_RESPAWN_DELAY_MS ? " (backoff)" : ""}`)
    );
    if (!stopping) setTimeout(spawnServer, delay);
    // Escalate in case the NEXT attempt also fails quickly; harmless if it
    // doesn't, since a stable run resets this before it's ever read again.
    respawnDelayMs = Math.min(respawnDelayMs * 2, MAX_RESPAWN_DELAY_MS);
  });
  child.on("error", (err) => {
    log(`server failed to start: ${err.message}`);
  });
}

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`supervisor received ${signal} — stopping`);
  removePid(SUPERVISOR_PID_FILE);
  if (child) {
    try {
      child.kill();
    } catch (err) {
      // Already gone.
    }
  }
  setTimeout(() => process.exit(0), 300);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

async function main() {
  // The authoritative check is the port, not any pid file: Windows recycles
  // pids, so a stale pid file that happens to match an unrelated live
  // process would block a legitimate boot-time start — catastrophically
  // worse than the duplicate-instance bug this check exists to catch (see
  // the project notes' restart-tooling note). If something answers /api/health
  // with ok:true, an instance is already serving; refuse to start and
  // leave both pid files exactly as they are.
  const existing = await fetchHealth();
  if (existing && existing.ok === true) {
    log(
      `refusing to start — another instance is already serving at http://${HOST}:${PORT}/api/health ` +
        `(reports pid ${existing.pid ?? "unknown"}, buildId ${existing.buildId ?? "unknown"}); pid files left untouched`
    );
    process.exitCode = 1;
    return;
  }
  writePid(SUPERVISOR_PID_FILE, process.pid);
  log(`supervisor started (pid ${process.pid})`);
  spawnServer();
}

main();
