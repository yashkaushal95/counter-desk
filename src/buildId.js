"use strict";
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = path.join(__dirname, "..");
const SRC_DIR = path.join(ROOT, "src");
const GIT_TIMEOUT_MS = 2000;

// A build identifier for exactly one purpose: telling a long-running,
// never-restarted Node process apart from what's actually on disk right
// now. express.static() (and res.sendFile()) re-read files from disk on
// every request, so the served frontend is always current — but everything
// require()'d into this process (every route handler, every module under
// src/) is frozen at whatever it was when this process started. Editing
// files on disk has no effect on that until the process is stopped and
// started again. That mismatch is silent and looks exactly like a bug (see
// build-log.md's Phase 3b bug-triage entry) — this exists to make it loud.
//
// git's short commit hash is the primary identifier. Falls back to a hash
// of src/'s own file contents when git isn't available at all (e.g. a
// deployment that's a plain copy of the files, not a clone — the shop
// laptop's install path isn't guaranteed to be one).
function hashSrcDir() {
  const files = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  })(SRC_DIR);
  const hash = crypto.createHash("sha256");
  for (const f of files) {
    hash.update(path.relative(ROOT, f));
    hash.update("\0");
    hash.update(fs.readFileSync(f));
    hash.update("\0");
  }
  return "src-" + hash.digest("hex").slice(0, 10);
}

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
}

// Beyond the committed HEAD hash: this project's own convention is to leave
// changes uncommitted for review (project notes — "never commit
// unless explicitly asked"), so a plain HEAD hash alone would miss the most
// likely real staleness case for how this repo is actually worked on —
// edited, tested against a running server, left uncommitted. When the tree
// is dirty, fold a fingerprint of the actual uncommitted content (tracked
// diff + untracked file bytes) into the id, so it moves on every edit, not
// just every commit.
function gitDirtySuffix() {
  const status = git(["status", "--porcelain"]);
  if (!status.trim()) return "";
  const diff = git(["diff", "HEAD"]);
  const hash = crypto.createHash("sha256");
  hash.update(status);
  hash.update("\0");
  hash.update(diff);
  status.split("\n").forEach((line) => {
    if (line.slice(0, 2) === "??") {
      const rel = line.slice(3).trim();
      try {
        hash.update(fs.readFileSync(path.join(ROOT, rel)));
      } catch (e) {
        // untracked path is a directory, or vanished between status and
        // read — either way, nothing to fold in.
      }
    }
  });
  return "-dirty-" + hash.digest("hex").slice(0, 8);
}

// Recomputed fresh on every call (never cached by the caller) so it always
// reflects the current filesystem/git state — the whole point being that
// this must NOT be subject to the same staleness it exists to detect.
function computeBuildId() {
  try {
    const head = git(["rev-parse", "--short", "HEAD"]).trim();
    if (!head) throw new Error("empty HEAD");
    return head + gitDirtySuffix();
  } catch (e) {
    return hashSrcDir();
  }
}

// The frozen half of the pair, memoised on first call: what the code was
// when this process started. computeBuildId() above must NEVER be cached —
// it is the live reading, and caching it would subject it to the exact
// staleness it exists to detect. This one is the opposite by design, and
// exists so there is only ONE frozen value in the process: src/server.js's
// BUILD_ID (which /api/health reports as `buildId`) and the nightly health
// report's own "is this process running old code" line both come from
// here, so the endpoint and the email can never name different builds.
// Added Phase 8; before it, server.js held the only frozen copy and a
// second consumer would have had to make its own.
let STARTUP_BUILD_ID = null;
function startupBuildId() {
  if (STARTUP_BUILD_ID == null) STARTUP_BUILD_ID = computeBuildId();
  return STARTUP_BUILD_ID;
}

module.exports = { computeBuildId, startupBuildId };
