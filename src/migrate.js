"use strict";
const fs = require("fs");
const path = require("path");
const { db, nowISO } = require("./db");

const MIGRATIONS_DIR = path.join(__dirname, "..", "migrations");

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name       TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);

  const applied = new Set(
    db.prepare("SELECT name FROM _migrations").all().map((r) => r.name)
  );

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort(); // "001_init.sql" < "002_..." lexically, which matches numerically here

  const record = db.prepare(
    "INSERT INTO _migrations (name, applied_at) VALUES (?, ?)"
  );

  let ranCount = 0;
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const run = db.transaction(() => {
      db.exec(sql);
      record.run(file, nowISO());
    });
    run();
    ranCount++;
    console.log(`migrated: ${file}`);
  }

  if (ranCount === 0) console.log("migrate: nothing to do, schema up to date");
  return ranCount;
}

if (require.main === module) {
  migrate();
}

module.exports = { migrate };
