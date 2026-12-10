"use strict";
const { db } = require("../src/db");
const { runBackup } = require("../src/backupOps");

async function backup() {
  const result = await runBackup();
  if (!result.ok) throw new Error(result.error);
  console.log(`backup written: ${result.path}`);
  return result.path;
}

if (require.main === module) {
  backup()
    .then(() => db.close())
    .catch((err) => {
      console.error("backup failed:", err);
      process.exitCode = 1;
    });
}

module.exports = { backup };
