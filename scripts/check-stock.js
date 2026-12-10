"use strict";
const { checkStock } = require("../src/stockCheck");

const { totalItems, liveCount, archivedCount, mismatches } = checkStock();

console.log(`Stock ledger check: ${liveCount} live item(s), ${archivedCount} archived — ${totalItems} total.`);
if (!mismatches.length) {
  console.log(`All ${totalItems} consistent.`);
} else {
  console.error(`${mismatches.length} of ${totalItems} item(s) mismatched:`);
  mismatches.forEach((m) => {
    console.error(
      `  ${m.description}${m.brand ? " — " + m.brand : ""} (${m.id}): qty=${m.qty}, moves sum=${m.moveSum}, diff=${m.diff}`
    );
  });
  process.exitCode = 1;
}
