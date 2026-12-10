"use strict";
const path = require("path");
const platform = require("../../src/platform");

// Same precedence as src/db.js's DATA_DIR: an explicit DESK_DATA_DIR
// override first, otherwise the platform default. Duplicated here (rather
// than requiring src/db.js, which would open a better-sqlite3 connection
// just to read a path) because scripts/supervisor.js and
// scripts/stopServer.js need this before the server process — the thing
// that actually owns the database connection — has even started, and must
// never hold their own handle on desk.sqlite themselves.
function resolveDataDir() {
  return process.env.DESK_DATA_DIR ? path.resolve(process.env.DESK_DATA_DIR) : platform.defaultDataDir();
}

module.exports = { resolveDataDir };
