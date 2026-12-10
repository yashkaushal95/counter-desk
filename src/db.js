"use strict";
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const platform = require("./platform");

const ROOT = path.join(__dirname, "..");
// Data root: DESK_DATA_DIR overrides, otherwise a platform-appropriate
// default outside the project folder (see PLATFORM_ADDENDUM.md section 1/2)
// — so the database survives a re-clone of the repo and isn't sitting in a
// folder that might be iCloud/OneDrive-synced file-by-file.
const DATA_DIR = process.env.DESK_DATA_DIR
  ? path.resolve(process.env.DESK_DATA_DIR)
  : platform.defaultDataDir();
const DB_PATH = path.join(DATA_DIR, "desk.sqlite");

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

function nowISO() {
  return new Date().toISOString();
}

module.exports = { db, DB_PATH, DATA_DIR, ROOT, nowISO };
