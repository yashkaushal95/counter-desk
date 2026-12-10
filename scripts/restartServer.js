"use strict";
// Orchestrates a full stop + fresh start + wait-for-health, used by the
// "Restart Counter Desk" desktop shortcut (scripts/lib/desktopShortcuts.js's
// generated restart-counter-desk.vbs). Exits 0 only once a NEW server
// process is confirmed answering /api/health — specifically, one reporting
// a pid different from whatever answered before the stop. Before 15 Aug
// 2026 this exited 0 whenever ANYTHING answered /api/health, which is what
// let it report success while an orphaned old server, never actually
// stopped, was the one still holding the port (see the project notes' restart-
// tooling note and the 14 Aug 2026 incident). Never opens a console of its
// own: stopServer()'s taskkill and startServer()'s spawn both pass
// windowsHide (see scripts/lib/killPid.js and scripts/startServer.js), and
// the supervisor's own respawn of src/server.js does too
// (scripts/supervisor.js) — so the end state is exactly what autostart
// leaves: the app running, nothing visible.
const { stopServer } = require("./stopServer");
const { startServer } = require("./startServer");
const { fetchHealth } = require("./lib/health");

const HEALTH_TIMEOUT_MS = 30000;
const POLL_INTERVAL_MS = 500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Polls /api/health until it answers ok:true with a pid other than
// beforePid, or HEALTH_TIMEOUT_MS elapses. beforePid === undefined (nothing
// was serving before the stop) means the first successful answer counts.
// Returns the satisfying health body, or null on timeout.
async function waitForNewPid(beforePid) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const health = await fetchHealth();
    if (health && health.ok === true && health.pid !== beforePid) return health;
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

// A surviving supervisor is not safe to start a second instance next to:
// with its own child dead, it answers nothing at /api/health for the
// length of its own respawn backoff, so a fresh supervisor's health probe
// (scripts/supervisor.js) sees a clean port, passes, and a second
// supervisor starts next to the first — two supervisors, one orphaned (the
// 15 Aug 2026 fix for the 14 Aug 2026 orphaned-supervisor incident, found
// by reproducing it through this exact recovery path). A surviving SERVER
// is different: it keeps answering /api/health itself, so the new
// supervisor's own probe refuses correctly on its own — no special case
// needed for that half.
function shouldStartAfterStop(stopOutcome) {
  return !stopOutcome.supervisorSurvived;
}

async function main() {
  const before = await fetchHealth();
  const beforePid = before && before.ok === true ? before.pid : undefined;

  const stopOutcome = await stopServer();
  stopOutcome.results.forEach((r) => console.log(r));
  if (!stopOutcome.ok) {
    console.error(
      "restartServer: stop did not fully succeed — " +
        stopOutcome.survivors.map((s) => `${s.label} (pid ${s.pid}) still running`).join(", ")
    );
    if (!shouldStartAfterStop(stopOutcome)) {
      const survivor = stopOutcome.survivors.find((s) => s.label === "supervisor");
      console.error(
        `restartServer: the old supervisor (pid ${survivor.pid}) is still running — not starting a second one. ` +
          "It will bring its own server back up on its own, within its respawn backoff (a few seconds)."
      );
      return false;
    }
    // Falls through to startServer() only because the survivor here is the
    // SERVER, not the supervisor: a surviving server keeps answering
    // /api/health on its own, so scripts/supervisor.js's own health probe
    // (15 Aug 2026) refuses to start a second instance next to it — the
    // pid-change check below then correctly times out and reports failure.
    // See shouldStartAfterStop() above for why a surviving supervisor is
    // bailed out instead of falling through the same way.
  }

  startServer();
  const after = await waitForNewPid(beforePid);
  if (!after) {
    console.error(
      `restartServer: no new process answered /api/health with a pid different from ${beforePid ?? "(none)"} within ${HEALTH_TIMEOUT_MS}ms`
    );
    return false;
  }
  console.log(`restartServer: healthy — pid ${beforePid ?? "(none)"} -> ${after.pid}`);
  return true;
}

if (require.main === module) {
  main().then((ok) => process.exit(ok ? 0 : 1));
}

module.exports = { waitForNewPid, shouldStartAfterStop };
