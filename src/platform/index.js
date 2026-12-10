"use strict";

// Single cross-platform interface. Everything else in the app stays
// platform-blind and requires this module rather than mac.js/win.js
// directly. See PLATFORM_ADDENDUM.md section 1 for the interface contract.
module.exports = process.platform === "win32" ? require("./win") : require("./mac");
