"use strict";
const { db, nowISO } = require("./db");
const { ulid } = require("./id");

const DOC_KINDS = new Set(["EST", "TAX", "PROFORMA"]);

// Indian financial year (1 April – 31 March) for a given ISO date, e.g.
// "2026-08-07" -> "2026-27".
function financialYear(dateISO) {
  const d = new Date(dateISO);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const startYear = m >= 4 ? y : y - 1;
  const endYY = String((startYear + 1) % 100).padStart(2, "0");
  return `${startYear}-${endYY}`;
}

// One counter row per estimate series, one per (kind, financial year) for
// tax/proforma so invoice numbering is gapless and sequential within a
// financial year, per plan section 3 rule 2.
function counterName(kind, fy) {
  return kind === "EST" ? "EST" : `${kind}:${fy}`;
}

// TAX and PROFORMA already draw from separate counters (see counterName()
// above) but, before this fix, both formatted to the identical
// "CD/<fy>/<seq>" string — each counter starts its own sequence at 1, so
// the first proforma ever issued and the first tax invoice ever issued
// would both format to "CD/2026-27/0001". documents.number is globally
// UNIQUE (migrations/001_init.sql), so whichever of the two hit that number
// second would fail to insert outright — a real tax invoice could fail to
// save at the counter because of an unrelated proforma issued earlier in
// the year. TAX's format is confirmed with the accountant (10 Aug 2026,
// see the project notes) and stays exactly as it was; PROFORMA gets its own "PF"
// segment so the two can never collide by construction, not by luck, and
// so the two are visibly distinguishable at a glance on paper.
function formatNumber(kind, fy, seq) {
  if (kind === "EST") return String(seq);
  if (kind === "PROFORMA") return `CD/PF/${fy}/${String(seq).padStart(4, "0")}`;
  return `CD/${fy}/${String(seq).padStart(4, "0")}`;
}

// Allocates the next number for a document kind and consumes it immediately
// (via the counters row), whether or not the document that follows is ever
// saved successfully — call only inside the same transaction as the insert.
function allocateDocumentNumber(kind, fy) {
  if (!DOC_KINDS.has(kind)) throw new Error(`allocateDocumentNumber: invalid kind "${kind}"`);
  const name = counterName(kind, fy);
  const row = db.prepare("SELECT next_value FROM counters WHERE name = ?").get(name);
  const seq = row ? row.next_value : 1;
  db.prepare(
    `INSERT INTO counters (name, next_value) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET next_value = excluded.next_value`
  ).run(name, seq + 1);
  return formatNumber(kind, fy, seq);
}

// Documents are insert-only. There is deliberately no updateDocument(): to
// correct a saved document, cancel it and create a new one. This is the only
// function that writes to `documents` and `document_lines`.
const createDocument = db.transaction(function createDocument(doc, lines) {
  if (!DOC_KINDS.has(doc.kind)) throw new Error(`createDocument: invalid kind "${doc.kind}"`);
  if (!lines || !lines.length) throw new Error("createDocument: at least one line is required");

  const id = ulid();
  const fy = doc.fy || financialYear(doc.doc_date);
  const number = allocateDocumentNumber(doc.kind, fy);
  const createdAt = nowISO();

  db.prepare(
    `INSERT INTO documents (
       id, kind, number, fy, doc_date,
       party_name, party_address, party_gstin, party_state, party_state_code, party_phone,
       consignee_name, consignee_address, consignee_gstin, consignee_state, consignee_state_code,
       transport_mode, payment_mode, place_of_supply,
       rate_inclusive, interstate, discount_pct, discount_type, discount_value,
       subtotal, taxable, cgst, sgst, igst, other, round_off, total, amount_words,
       status, note, pdf_path, created_at, idempotency_key
     ) VALUES (
       @id, @kind, @number, @fy, @doc_date,
       @party_name, @party_address, @party_gstin, @party_state, @party_state_code, @party_phone,
       @consignee_name, @consignee_address, @consignee_gstin, @consignee_state, @consignee_state_code,
       @transport_mode, @payment_mode, @place_of_supply,
       @rate_inclusive, @interstate, @discount_pct, @discount_type, @discount_value,
       @subtotal, @taxable, @cgst, @sgst, @igst, @other, @round_off, @total, @amount_words,
       'live', @note, @pdf_path, @created_at, @idempotency_key
     )`
  ).run({
    id,
    kind: doc.kind,
    number,
    fy,
    doc_date: doc.doc_date,
    party_name: doc.party_name ?? null,
    party_address: doc.party_address ?? null,
    party_gstin: doc.party_gstin ?? null,
    party_state: doc.party_state ?? null,
    party_state_code: doc.party_state_code ?? null,
    party_phone: doc.party_phone ?? null,
    consignee_name: doc.consignee_name ?? null,
    consignee_address: doc.consignee_address ?? null,
    consignee_gstin: doc.consignee_gstin ?? null,
    consignee_state: doc.consignee_state ?? null,
    consignee_state_code: doc.consignee_state_code ?? null,
    transport_mode: doc.transport_mode ?? null,
    payment_mode: doc.payment_mode ?? null,
    place_of_supply: doc.place_of_supply ?? null,
    rate_inclusive: doc.rate_inclusive ? 1 : 0,
    interstate: doc.interstate ? 1 : 0,
    discount_pct: doc.discount_pct ?? 0,
    discount_type: doc.discount_type === "amount" ? "amount" : "pct",
    discount_value: doc.discount_value ?? 0,
    subtotal: doc.subtotal ?? null,
    taxable: doc.taxable ?? null,
    cgst: doc.cgst ?? null,
    sgst: doc.sgst ?? null,
    igst: doc.igst ?? null,
    other: doc.other ?? 0,
    round_off: doc.round_off ?? null,
    total: doc.total,
    amount_words: doc.amount_words ?? null,
    note: doc.note ?? null,
    pdf_path: doc.pdf_path ?? null,
    created_at: createdAt,
    idempotency_key: doc.idempotency_key ?? null,
  });

  const insertLine = db.prepare(
    `INSERT INTO document_lines (
       document_id, line_no, item_id, description, hsn, unit,
       qty, rate, gst_rate, amount, cost_at_sale
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  lines.forEach((line, i) => {
    insertLine.run(
      id,
      i + 1,
      line.item_id ?? null,
      line.description,
      line.hsn ?? null,
      line.unit ?? null,
      line.qty,
      line.rate,
      line.gst_rate,
      line.amount,
      line.cost_at_sale ?? null
    );
  });

  return { id, number, fy, createdAt };
});

// The only allowed mutation of a saved document: flip it to cancelled and
// record why. Number, totals and lines are untouched, so the number stays
// consumed and no later document can reuse it.
const cancelDocument = db.transaction(function cancelDocument(documentId, reason) {
  const doc = db.prepare("SELECT id, status FROM documents WHERE id = ?").get(documentId);
  if (!doc) throw new Error(`cancelDocument: unknown document ${documentId}`);
  if (doc.status === "cancelled") {
    throw new Error(`cancelDocument: document ${documentId} is already cancelled`);
  }

  const at = nowISO();
  db.prepare(
    "UPDATE documents SET status = 'cancelled', cancelled_at = ?, cancelled_reason = ? WHERE id = ?"
  ).run(at, reason ?? null, documentId);

  return { id: documentId, cancelledAt: at };
});

module.exports = {
  financialYear,
  allocateDocumentNumber,
  createDocument,
  cancelDocument,
  DOC_KINDS,
};
