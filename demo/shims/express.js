"use strict";
// The part of Express the server uses: routes, params, JSON bodies and the
// error handler. app.handle() takes the place of a listening socket.

function compile(route) {
  if (typeof route !== "string") return () => ({});
  const keys = [];
  const source = route.replace(/[.]/g, "\\.").replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)"));
  return (path, prefix) => {
    const m = new RegExp(`^${source}${prefix ? "(?:/|$)" : "$"}`).exec(path);
    return m && Object.fromEntries(keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
  };
}

function express() {
  const stack = [];
  const app = {
    use(route, handler) {
      if (typeof route === "function") [route, handler] = [null, route];
      stack.push({ match: compile(route), prefix: true, handler });
    },
    // Calls `done({ status, headers, body })` as soon as a handler responds,
    // which for every handler without an await is before this returns.
    handle({ method = "GET", url, body }, done) {
      const { pathname, searchParams } = new URL(url, "http://demo");
      const req = { method, path: pathname, query: Object.fromEntries(searchParams), body: body || {}, params: {} };
      const headers = {};
      const chunks = [];
      const res = {
        statusCode: 200,
        headersSent: false,
        status(code) { res.statusCode = code; return res; },
        setHeader(name, value) { headers[name] = value; },
        json(value) { headers["Content-Type"] = "application/json"; res.end(JSON.stringify(value)); },
        write(chunk, written) { res.headersSent = true; chunks.push(chunk); if (written) written(); return true; }, // the workbook arrives in pieces
        end(data) { res.headersSent = true; done({ status: res.statusCode, headers, body: chunks.length ? new Blob(data ? [...chunks, data] : chunks) : data }); },
        on() {},
      };
      let i = 0;
      const next = (err) => {
        while (i < stack.length) {
          const layer = stack[i++];
          if (layer.method && layer.method !== method) continue;
          if ((layer.handler.length === 4) !== !!err) continue;
          const params = layer.match(pathname, layer.prefix);
          if (!params) continue;
          req.params = params;
          try {
            if (err) return layer.handler(err, req, res, next);
            const result = layer.handler(req, res, next);
            if (result && result.catch) result.catch(next);
          } catch (e) {
            next(e);
          }
          return;
        }
      };
      next();
    },
  };
  for (const m of ["get", "post", "put", "patch", "delete"]) {
    app[m] = (route, handler) => stack.push({ method: m.toUpperCase(), match: compile(route), handler });
  }
  return app;
}
const pass = () => (req, res, next) => next();
express.json = pass;
express.static = pass;

module.exports = express;
