"use strict";
// Stand-ins for the Node modules the server loads. Whatever needs a real
// computer (files, processes, printers, mail) refuses if it is ever called.
const migrations = require("demo:migrations");

const off = (what) => () => { throw new Error(`${what} is off in the demo`); };
const missing = (p) => { throw Object.assign(new Error(`no such file: ${p}`), { code: "ENOENT" }); };
const join = (...parts) => {
  const out = [];
  for (const part of parts.join("/").split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return "/" + out.join("/");
};

module.exports = {
  fs: {
    mkdirSync() {},
    existsSync: () => false,
    readdirSync: (dir) => (dir.endsWith("/migrations") ? Object.keys(migrations) : []),
    readFileSync: (p) => migrations[p.split("/").pop()] || missing(p),
    statSync: missing,
  },
  path: { join, resolve: join, dirname: (p) => join(p, ".."), basename: (p) => p.split("/").pop(), sep: "/" },
  os: { homedir: () => "/demo", tmpdir: () => "/tmp" },
  crypto: { randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)) },
  util: { promisify: (fn) => fn },
  zlib: { gzipSync: off("compression") },
  child_process: { execFile: off("running programs"), execFileSync: off("running programs") },
  http: {},
  nodemailer: { createTransport: off("e-mail") },
};
