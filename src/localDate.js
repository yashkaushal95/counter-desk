"use strict";

// Converts a full ISO instant (created_at / at columns, always
// new Date().toISOString()) to the server's local calendar date, the same
// way shared.todayISO() does for "today" -- so "today" always matches the
// day an operator watching the screen would call today.
//
// This lives in its own module rather than in src/dailySummary.js, where it
// used to sit, because src/margin.js needs it too and src/dailySummary.js
// requires src/margin.js -- requiring it back the other way would be a
// module cycle, and a second copy of it would be exactly the parallel-
// implementation defect this codebase keeps producing. src/dailySummary.js
// re-exports it unchanged, so src/dayClose.js and every other existing
// caller is unaffected.
function localDateOf(isoTimestamp) {
  const d = new Date(isoTimestamp);
  return new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
}

module.exports = { localDateOf };
