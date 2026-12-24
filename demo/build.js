"use strict";
// Puts the whole demo into one file, dist/demo/index.html: the app's page, styles
// and scripts as they are in public/, and its server bundled for the browser.
// The landing page in site/ goes in front of it.
const fs = require("fs");
const path = require("path");
const esbuild = require("esbuild");

const ROOT = path.join(__dirname, "..");
const read = (...p) => fs.readFileSync(path.join(...p), "utf8");
const shim = (name) => path.join(__dirname, "shims", name);

const PACKAGES = { "better-sqlite3": shim("sqlite.js"), express: shim("express.js"), exceljs: require.resolve("exceljs/dist/exceljs.min.js") };
const REPLACED = { "src/platform/index.js": shim("platform.js"), "src/pdf.js": shim("pdf-server.js"), "src/buildId.js": shim("build-id.js") };
const NODE = /^(?:node:)?(fs|os|path|crypto|child_process|util|zlib|http|nodemailer)$/;

const inBrowser = {
  name: "in-browser",
  setup(build) {
    build.onResolve({ filter: /^[a-z]/ }, ({ path: name }) => {
      if (PACKAGES[name]) return { path: PACKAGES[name] };
      if (NODE.test(name)) return { path: NODE.exec(name)[1], namespace: "node" };
      if (name === "demo:migrations") return { path: name, namespace: "migrations" };
    });
    build.onResolve({ filter: /^\./ }, (args) => {
      const file = path.relative(ROOT, path.resolve(args.resolveDir, args.path)).replace(/\\/g, "/");
      const to = REPLACED[file] || REPLACED[`${file}.js`] || REPLACED[`${file}/index.js`];
      return to && { path: to };
    });
    build.onLoad({ filter: /.*/, namespace: "node" }, ({ path: name }) => ({ contents: `module.exports = require(${JSON.stringify(shim("node.js"))}).${name}`, resolveDir: __dirname }));
    build.onLoad({ filter: /.*/, namespace: "migrations" }, () => {
      const dir = path.join(ROOT, "migrations");
      return { contents: JSON.stringify(Object.fromEntries(fs.readdirSync(dir).map((f) => [f, read(dir, f)]))), loader: "json" };
    });
  },
};

const CSP = "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'self'; form-action 'none'; base-uri 'none'";
const HEAD = `<meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>Counter Desk demo: billing and stock for a small shop</title>
<meta name="description" content="Try Counter Desk, a GST billing and stock app for small shops, on made-up data. It runs in the browser: nothing you type leaves the page.">`;

const inline = (code) => `<script>${code.replace(/<\/(script)/gi, "<\\/$1")}</script>`;

(async () => {
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(__dirname, "server.js")],
    bundle: true, write: false, minify: true, format: "iife", target: "es2022", platform: "browser", charset: "utf8", legalComments: "none",
    define: { __dirname: '"/app/src"', global: "globalThis", "require.main": "undefined" },
    inject: [shim("process.js")],
    loader: { ".wasm": "binary", ".ttf": "binary" },
    plugins: [inBrowser],
  });
  const css = read(ROOT, "public/style.css");
  const scripts = [outputFiles[0].text, read(ROOT, "src/lib/shared.js"), read(ROOT, "src/lib/dayCloseUI.js"), read(ROOT, "public/app.js"), read(__dirname, "ui.js")];
  for (const code of scripts) if (/<!--/.test(code)) throw new Error("a script contains <!--, which would break the page when inlined");

  const swap = (html, find, put) => {
    if (html.split(find).length !== 2) throw new Error(`public/index.html: expected one ${find}`);
    return html.split(find).join(put);
  };
  let html = read(ROOT, "public/index.html");
  html = swap(html, /<title>.*<\/title>/.exec(html)[0], HEAD);
  html = swap(html, '<link rel="stylesheet" href="/style.css">', `<style id="appCss">${css}</style>\n<style>${read(__dirname, "demo.css")}</style>`);
  html = swap(html, '<script src="/lib/shared.js"></script>', scripts.slice(0, 2).map(inline).join("\n"));
  html = swap(html, '<script src="/lib/dayCloseUI.js"></script>', inline(scripts[2]));
  html = swap(html, '<script src="/app.js"></script>', scripts.slice(3).map(inline).join("\n"));

  const dist = path.join(__dirname, "dist");
  fs.rmSync(dist, { recursive: true, force: true });
  fs.cpSync(path.join(__dirname, "site"), dist, { recursive: true });
  fs.mkdirSync(path.join(dist, "demo"));
  fs.writeFileSync(path.join(dist, "demo", "index.html"), html);
  fs.writeFileSync(path.join(dist, ".nojekyll"), ""); // tells GitHub Pages to serve the files as they are
  console.log(`dist/demo/index.html: ${(Buffer.byteLength(html) / 1048576).toFixed(2)} MB, ${(require("zlib").gzipSync(html).length / 1048576).toFixed(2)} MB compressed`);
})().catch((err) => { console.error(err.message || err); process.exit(1); });
