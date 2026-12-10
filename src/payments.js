"use strict";
const { db, nowISO } = require("./db");
const shared = require("./lib/shared");

// The only function permitted to write the payments table. Append-only —
// there is no updatePayment() — matching documents' own immutability (plan
// section 11: payments are never stored on documents, and a balance
// collected later is simply another row).
//
// Because it is the single writer, it is also where the "no more money than
// the bill" rule lives (Phase 4, Aug 2026) — see the guard below.
const recordPayment = db.transaction(function recordPayment(documentId, payment) {
  const doc = db.prepare("SELECT id, total FROM documents WHERE id = ?").get(documentId);
  if (!doc) throw new Error(`recordPayment: unknown document ${documentId}`);

  const amount = Number(payment.amount);
  if (!isFinite(amount) || amount <= 0) {
    throw new Error("recordPayment: amount must be a positive number");
  }
  if (!payment.mode) throw new Error("recordPayment: mode is required");

  // Over-payment guard (Phase 4, Aug 2026). A mis-keyed amount — 32200 typed
  // for 3220 — produces a negative balance, and shared.js's paymentSummary()
  // treats balance <= 0.004 as "Paid in full", so the mis-key prints on the
  // customer's copy as fully settled and leaves no trace on any screen.
  // Blocked rather than warned: the printed bill is the only record, and
  // nothing anywhere reports an over-payment back to anyone.
  //
  // It lives here, in the single writer, and NOT in the mixed-payment path,
  // because the same mis-key is reachable from the payment tap's
  // "Other / part payment" amount and from the collect-balance modal.
  // Guarding one sibling and not its twins is this project's signature
  // defect — see the project notes.
  //
  // 0.004 is deliberately the same epsilon paymentSummary() uses for
  // "Paid in full", so the guard and the printed bill can never disagree.
  //
  // Inside saveDocument()'s transaction the two rows of a mixed payment are
  // written sequentially, so the second call sees the first: an over-total
  // pair trips here and the WHOLE save — document, lines, stock — rolls
  // back. Nothing partial lands.
  //
  // This message is shown to the operator verbatim (server.js sendError ->
  // app.js fetchJSON -> showBillError, and the collect-balance modal toasts
  // the same string), so it is written as plain language with no error code.
  const alreadyPaid = db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS received FROM payments WHERE document_id = ? AND status = 'live'")
    .get(documentId).received;
  const billTotal = Number(doc.total);
  if (alreadyPaid + amount - billTotal > 0.004) {
    throw new Error(
      `That is more than the bill. The bill total is Rs ${shared.inr(billTotal, true)}, ` +
        `and the payments entered come to Rs ${shared.inr(alreadyPaid + amount, true)}. ` +
        `Nothing has been saved — check the amounts and try again.`
    );
  }

  const at = nowISO();
  const receivedAt = payment.received_at || shared.todayISO();

  const info = db
    .prepare(
      `INSERT INTO payments (document_id, amount, mode, reference, received_at, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(documentId, amount, payment.mode, payment.reference || null, receivedAt, payment.note || null, at);

  return {
    id: info.lastInsertRowid,
    documentId,
    amount,
    mode: payment.mode,
    reference: payment.reference || null,
    receivedAt,
    note: payment.note || null,
    createdAt: at,
  };
});

// Flags every live payment against a document as cancelled rather than
// deleting it — called only from billing.js's voidDocument, inside the same
// outer transaction as the document cancel. Money that changed hands is a
// fact even when the document is void.
const cancelPaymentsForDocument = db.transaction(function cancelPaymentsForDocument(documentId) {
  const at = nowISO();
  db.prepare(
    "UPDATE payments SET status = 'cancelled', cancelled_at = ? WHERE document_id = ? AND status = 'live'"
  ).run(at, documentId);
});

function paymentsForDocument(documentId) {
  return db.prepare("SELECT * FROM payments WHERE document_id = ? ORDER BY received_at, id").all(documentId);
}

// Balance due, derived fresh every time from documents.total minus every
// non-cancelled payment — never stored, so it cannot drift from the
// underlying rows.
function balanceForDocument(documentId) {
  const doc = db.prepare("SELECT id, total FROM documents WHERE id = ?").get(documentId);
  if (!doc) throw new Error(`balanceForDocument: unknown document ${documentId}`);
  const row = db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS received FROM payments WHERE document_id = ? AND status = 'live'")
    .get(documentId);
  return { total: doc.total, received: row.received, balance: doc.total - row.received };
}

module.exports = {
  recordPayment,
  cancelPaymentsForDocument,
  paymentsForDocument,
  balanceForDocument,
};
