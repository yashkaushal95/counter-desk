-- ---------- stock ----------
CREATE TABLE items (
  id             TEXT PRIMARY KEY,          -- ulid
  description    TEXT NOT NULL,             -- "165/80 R14 ZVTS"
  brand          TEXT,
  category       TEXT NOT NULL,             -- Tyre | Tube / Flap | Battery | Oil / Lubricant | Other
  hsn            TEXT,
  unit           TEXT DEFAULT 'Nos',        -- Nos | Ltr | Set
  qty            REAL NOT NULL DEFAULT 0,
  cost           REAL,                      -- current landed cost per unit
  sale           REAL,                      -- current sale price per unit  (EDITABLE, tracked)
  mrp            REAL,
  gst_rate       REAL NOT NULL DEFAULT 18,
  purchase_year  TEXT,                      -- shelf-life flag for oils
  source_sheet   TEXT,                      -- provenance from the seed, e.g. "TYRES-A", "OILS-B"
  notes          TEXT,
  archived       INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

-- ---------- price history ----------
CREATE TABLE price_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     TEXT NOT NULL REFERENCES items(id),
  kind        TEXT NOT NULL CHECK (kind IN ('cost','sale','mrp')),
  old_value   REAL,
  new_value   REAL NOT NULL,
  changed_at  TEXT NOT NULL,
  source      TEXT NOT NULL,                -- 'seed' | 'manual' | 'import' | 'bulk-revision'
  reason      TEXT
);
CREATE INDEX idx_ph_item ON price_history(item_id, kind, changed_at);

-- ---------- stock movement ----------
CREATE TABLE stock_moves (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id       TEXT NOT NULL REFERENCES items(id),
  delta         REAL NOT NULL,              -- negative on sale
  balance_after REAL NOT NULL,
  kind          TEXT NOT NULL,              -- seed | sale | sale_cancel | adjust | writeoff | bulk_sale
  ref_type      TEXT, ref_id TEXT,
  at            TEXT NOT NULL,
  note          TEXT
);

-- ---------- documents ----------
CREATE TABLE documents (
  id                 TEXT PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('EST','TAX','PROFORMA')),
  number             TEXT NOT NULL UNIQUE,  -- "1001"  |  "CD/2026-27/0001"
  fy                 TEXT NOT NULL,         -- "2026-27"
  doc_date           TEXT NOT NULL,
  party_name TEXT, party_address TEXT, party_gstin TEXT,
  party_state TEXT, party_state_code TEXT, party_phone TEXT,
  consignee_name TEXT, consignee_address TEXT, consignee_gstin TEXT,
  consignee_state TEXT, consignee_state_code TEXT,
  transport_mode TEXT, payment_mode TEXT, place_of_supply TEXT,
  rate_inclusive     INTEGER NOT NULL DEFAULT 1,
  interstate         INTEGER NOT NULL DEFAULT 0,
  discount_pct       REAL NOT NULL DEFAULT 0,
  subtotal REAL, taxable REAL, cgst REAL, sgst REAL, igst REAL,
  other REAL DEFAULT 0, round_off REAL, total REAL NOT NULL,
  amount_words       TEXT,
  status             TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','cancelled')),
  cancelled_at TEXT, cancelled_reason TEXT,
  note               TEXT,
  pdf_path           TEXT,                  -- where the archived PDF was written
  created_at         TEXT NOT NULL
);

CREATE TABLE document_lines (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id  TEXT NOT NULL REFERENCES documents(id),
  line_no      INTEGER NOT NULL,
  item_id      TEXT REFERENCES items(id),   -- null for a free-text line
  description  TEXT NOT NULL,
  hsn TEXT, unit TEXT,
  qty REAL NOT NULL, rate REAL NOT NULL, gst_rate REAL NOT NULL, amount REAL NOT NULL,
  cost_at_sale REAL                         -- snapshot: lets you compute realised margin later
);

-- ---------- vendor offers ----------
CREATE TABLE vendor_offers (
  id TEXT PRIMARY KEY, vendor TEXT, offer_date TEXT, offer_pct REAL,
  note TEXT, total_cost REAL, total_offer REAL, pdf_path TEXT, created_at TEXT
);
CREATE TABLE vendor_offer_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id TEXT NOT NULL REFERENCES vendor_offers(id),
  item_id TEXT, description TEXT, brand TEXT, category TEXT,
  qty REAL, cost_at_offer REAL
);

-- ---------- misc ----------
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE counters (name TEXT PRIMARY KEY, next_value INTEGER NOT NULL);
