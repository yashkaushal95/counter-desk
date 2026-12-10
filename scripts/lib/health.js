"use strict";
const http = require("http");

// Same HOST/PORT precedence as src/pdf.js and src/server.js's app.listen()
// — used by both scripts/supervisor.js (is something already serving?) and
// scripts/restartServer.js (did the pid actually change?), so it lives here
// once rather than as two copies that could drift.
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT) || 4173;

// Resolves to the parsed /api/health JSON body on a 200 response, or null
// if the server didn't answer, timed out, answered with anything other
// than 200, or returned something unparseable — every one of those cases
// means "nothing usable is being served right now," which is the only
// distinction either caller needs to make.
function fetchHealth(timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port: PORT, path: "/api/health", timeout: timeoutMs || 2000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(null);
        return;
      }
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          resolve(null);
        }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
  });
}

module.exports = { fetchHealth, HOST, PORT };
