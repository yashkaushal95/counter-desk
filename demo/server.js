"use strict";
// Runs the app's own server, unchanged, inside the page. The front end still
// calls fetch("/api/..."); here that reaches src/server.js directly instead
// of a network. Nothing a visitor types leaves the tab, and a reload starts
// again from the same made-up data.
const initSqlJs = require("sql.js/dist/sql-wasm.js");
const wasmBinary = require("sql.js/dist/sql-wasm.wasm");
const Database = require("better-sqlite3");

// What the demo turns off. The server refuses these, whatever the page shows.
const OFF = [
  [/^(PUT \/api\/settings|POST \/api\/counters\/)/, "Setup is read-only in this demo."],
  [/^POST \/api\/documents\/[^/]+\/print$/, "Printing is off in this demo."],
  [/^POST \/api\/(ops\/|day-close\/|health-report\/)/, "Backups, e-mail and restarts are off in this demo."],
];

let app;
let markReady;
const ready = new Promise((resolve) => (markReady = resolve));

async function start() {
  Database.SQL = await initSqlJs({ wasmBinary });
  app = require("../src/server.js"); // applies the migrations as it loads
  require("./seed.js")(app);
  markReady();
}

async function api(url, { method = "GET", body } = {}) {
  await ready;
  const off = OFF.find(([route]) => route.test(`${method} ${url.split("?")[0]}`));
  if (off) return Response.json({ error: off[1] }, { status: 403 });
  return new Promise((resolve) =>
    app.handle({ method, url, body: body && JSON.parse(body) }, (r) => resolve(new Response(r.body, { status: r.status, headers: r.headers })))
  );
}

window.fetch = (url, opts) =>
  String(url).startsWith("/api/") ? api(String(url), opts) : Promise.reject(new TypeError("The demo makes no network requests"));

window.Demo = { start, ready, billPdf: require("./pdf.js").billPdf, loadFonts: require("./pdf.js").loadFonts };
