"use strict";
const { db } = require("./db");
const { createDocument, cancelDocument } = require("./documents");
const { adjustStock } = require("./stock");
const { cancelPaymentsForDocument, recordPayment, paymentsForDocument } = require("./payments");

// Orchestrates the single-writer functions (createDocument only writes
// `documents`/`document_lines`, adjustStock only writes `items.qty`,
// recordPayment only writes `payments`) inside one outer transaction, so a
// save either fully lands — document, lines, every stock decrement and the
// payment tap — or not at all. better-sqlite3 nests
// db.transaction calls as SAVEPOINTs, so calling all three from here keeps
// each module's "only function that writes X" invariant intact while making
// the combined operation atomic. `payments` is an optional array — an unpaid
// document is a normal state (plan section 11), and a mixed Cash + UPI bill
// is two rows, one per mode, so payments.mode stays meaningful for the daily
// summary's per-mode split (Phase 4, Aug 2026).
//
// doc.idempotency_key (FIX 2, Aug 2026 feedback pass) is checked here, not
// inside createDocument, because a duplicate submission has to skip *all
// three* writers together — stock and the payment tap, not just the
// document row. app.js generates the key once per fresh draft and
// resend the same one on a manual retry (a page reload starts a new draft,
// so it gets a new key — see the migration's own comment for why that's the
// right boundary). Two saves under the same key must produce exactly one
// document, one stock movement per line, one payment row per entry: the second call
// returns the first's own result unchanged and writes nothing.
const saveDocument = db.transaction(function saveDocument(doc, lines, payments) {
  // Tolerates a bare object as well as an array so a single-payment caller
  // cannot silently record nothing.
  const list = Array.isArray(payments) ? payments : payments ? [payments] : [];
  if (doc.idempotency_key) {
    const existing = db.prepare("SELECT * FROM documents WHERE idempotency_key = ?").get(doc.idempotency_key);
    if (existing) {
      // EVERY live row, not just the first — a mixed bill has two, and a
      // retried save that returned only one would hand the client half the
      // money received. Reshaped to match recordPayment()'s own return
      // (camelCase, no `status`) rather than passed through as raw rows, so
      // callers of saveDocument() see the exact same `.payments` shape
      // whether this is the original request or a retried duplicate of it.
      const livePayments = paymentsForDocument(existing.id)
        .filter((p) => p.status === "live")
        .map((p) => ({
          id: p.id,
          documentId: p.document_id,
          amount: p.amount,
          mode: p.mode,
          reference: p.reference,
          receivedAt: p.received_at,
          note: p.note,
          createdAt: p.created_at,
        }));
      return {
        id: existing.id,
        number: existing.number,
        fy: existing.fy,
        createdAt: existing.created_at,
        duplicate: true,
        payments: livePayments,
      };
    }
  }
  const result = createDocument(doc, lines);
  lines.forEach((line) => {
    if (line.item_id) {
      adjustStock(line.item_id, -Math.abs(Number(line.qty)), "sale", {
        refType: "document",
        refId: result.id,
        note: `${doc.kind} ${result.number}`,
      });
    }
  });
  // Always an array, empty when unpaid — one uniform shape for the client,
  // no undefined branch to guard.
  result.payments = list.map((p) => recordPayment(result.id, p));
  return result;
});

// Cancels a document and restores the stock it consumed, atomically.
const voidDocument = db.transaction(function voidDocument(documentId, reason) {
  const doc = db.prepare("SELECT * FROM documents WHERE id = ?").get(documentId);
  if (!doc) throw new Error(`voidDocument: unknown document ${documentId}`);
  const lines = db
    .prepare("SELECT * FROM document_lines WHERE document_id = ? ORDER BY line_no")
    .all(documentId);

  const result = cancelDocument(documentId, reason);
  lines.forEach((line) => {
    if (line.item_id) {
      adjustStock(line.item_id, Math.abs(Number(line.qty)), "sale_cancel", {
        refType: "document",
        refId: documentId,
        note: `cancel ${doc.kind} ${doc.number}`,
      });
    }
  });
  // Money that changed hands is a fact even when the document is void — flag
  // rather than delete (plan section 11), atomically with the cancel.
  cancelPaymentsForDocument(documentId);
  return result;
});

module.exports = { saveDocument, voidDocument };
