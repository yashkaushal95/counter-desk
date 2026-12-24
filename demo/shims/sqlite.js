"use strict";
// The part of better-sqlite3 the app uses, on top of sql.js (SQLite compiled
// to WebAssembly). The database lives in memory and goes when the tab does.
// server.js sets Database.SQL once sql.js has loaded.

class Statement {
  constructor(db, sql) {
    this.db = db;
    this.stmt = db.raw.prepare(sql);
    this.names = [...new Set(sql.match(/@[A-Za-z_]\w*/g) || [])];
  }
  bind(args) {
    const last = args[args.length - 1];
    const named = last !== null && typeof last === "object" && !Array.isArray(last) && !(last instanceof Uint8Array);
    this.stmt.reset();
    if (named) {
      const params = {};
      for (const name of this.names) {
        // better-sqlite3 refuses a missing name; sql.js would store NULL.
        if (!(name.slice(1) in last)) throw new RangeError(`Missing named parameter "${name.slice(1)}"`);
        params[name] = last[name.slice(1)];
      }
      this.stmt.bind(params);
    } else if (args.length) {
      this.stmt.bind(args.flat());
    }
  }
  run(...args) {
    this.bind(args);
    this.stmt.step();
    this.stmt.reset();
    const { raw } = this.db;
    return {
      changes: raw.getRowsModified(),
      get lastInsertRowid() {
        return raw.exec("SELECT last_insert_rowid()")[0].values[0][0];
      },
    };
  }
  get(...args) {
    this.bind(args);
    const row = this.stmt.step() ? this.stmt.getAsObject() : undefined;
    this.stmt.reset();
    return row;
  }
  all(...args) {
    this.bind(args);
    const rows = [];
    while (this.stmt.step()) rows.push(this.stmt.getAsObject());
    this.stmt.reset();
    return rows;
  }
}

class Database {
  constructor() {
    this.raw = new Database.SQL.Database();
    this.depth = 0;
    this.cache = new Map(); // sql.js never frees a statement by itself, so each is prepared once
  }
  prepare(sql) {
    if (!this.cache.has(sql)) this.cache.set(sql, new Statement(this, sql));
    return this.cache.get(sql);
  }
  exec(sql) {
    this.raw.exec(sql);
    return this;
  }
  pragma(text) {
    const [result] = this.raw.exec(`PRAGMA ${text}`);
    return result ? result.values.map((v) => Object.fromEntries(result.columns.map((c, i) => [c, v[i]]))) : [];
  }
  transaction(fn) {
    const db = this;
    return function (...args) {
      const save = db.depth ? `sp${db.depth}` : null;
      db.raw.run(save ? `SAVEPOINT ${save}` : "BEGIN");
      db.depth++;
      try {
        const result = fn.apply(this, args);
        db.raw.run(save ? `RELEASE ${save}` : "COMMIT");
        return result;
      } catch (err) {
        db.raw.run(save ? `ROLLBACK TO ${save}; RELEASE ${save}` : "ROLLBACK");
        throw err;
      } finally {
        db.depth--;
      }
    };
  }
}

module.exports = Database;
