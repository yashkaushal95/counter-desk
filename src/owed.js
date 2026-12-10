"use strict";
const { db, nowISO } = require("./db");
const shared = require("./lib/shared");

// The only module permitted to touch the owed and owed_payments tables --
// src/prices.js (the only writer of items.cost/sale/mrp) and src/payments.js
// (the only writer of payments) set this pattern. Reads go through here too,
// not just writes, so the screen and any later phase have exactly one place to
// ask.
//
// WHAT THIS IS. "Money we owe" is the mirror of the Outstanding balances tab.
// That tab answers who owes us, how much the bill was, how much has come in and
// how much is still due. This answers the same four questions pointed the other
// way, for money the operator enters himself: who, how much altogether, how
// much has gone out, how much is left. It shares that tab's vocabulary
// deliberately -- one idea, one set of words.
//
// THE BALANCE IS NEVER STORED. Every read derives it as amount minus the sum of
// that entry's live payments, exactly as balanceForDocument() derives a
// customer's balance from documents.total. Nothing in this file writes a
// balance column, because there isn't one.
//
// THE RULE, AND WHY IT HAS TWO HALVES. What has been paid against an entry may
// never exceed what is owed on it. src/payments.js only needs one half of that,
// because documents.total is immutable and the only way to break the invariant
// is to pay too much. Here the amount owed is EDITABLE -- the operator mis-keys
// and has to be able to correct himself -- so the same invariant can also be
// broken from the other end, by lowering the amount below money that has
// already gone out. Both halves are enforced below, in this module, because
// guarding one entry point and not its twin is this project's signature defect;
// the project notes record five separate incidents of exactly that shape.
//
// EVERY MESSAGE THROWN HERE REACHES THE OPERATOR VERBATIM -- src/server.js's
// sendError() puts it in the JSON body, public/app.js's fetchJSON() throws it,
// and the screen toasts it -- so each one is plain language, carries no error
// code, and says what to do next. That rule was established in Phase 4.

// The same epsilon src/payments.js's recordPayment() uses, and the same one
// shared.paymentSummary() uses for "Paid in full". Deliberately identical: the
// guard below and the "Settled" a reader sees on screen must never be able to
// disagree about the same entry.
const EPSILON = 0.004;

// Matching the limits the app's other free-text fields use rather than picking
// fresh numbers. A second arbitrary limit in the same database is worth less
// than one shared
// one.
const MAX_WHO = 200;
const MAX_NOTE = 500;

// The single comparison behind both halves of the rule, in one function so the
// two callers cannot drift apart on the epsilon or on the direction of the
// subtraction. The two MESSAGES are written at their call sites instead:
// "that is more than you owe them" and "you have already paid more than that"
// are arithmetically the same test, but they need different plain-language
// advice, and the advice is the part the operator reads.
function exceeds(paidTotal, amountOwed) {
  return paidTotal - amountOwed > EPSILON;
}

// Shared by createOwed and updateOwed so a name typed on the add row and a name
// typed over an existing one are held to the same rule in one place.
function cleanWho(raw) {
  const who = raw == null ? "" : String(raw).trim();
  if (!who) throw new Error("Type who the money is owed to, then try again.");
  if (who.length > MAX_WHO) {
    throw new Error("That name is too long. Keep it under " + MAX_WHO + " characters.");
  }
  return who;
}

function cleanAmount(raw, label) {
  const amount = Number(raw);
  if (!isFinite(amount) || amount <= 0) {
    throw new Error(label + " has to be a number bigger than zero. Check it and try again.");
  }
  return amount;
}

function cleanNote(raw) {
  const trimmed = raw == null ? "" : String(raw).trim();
  if (trimmed.length > MAX_NOTE) {
    throw new Error("That note is too long. Keep it under " + MAX_NOTE + " characters.");
  }
  // An emptied note is stored as NULL rather than "", so "no note" has exactly
  // one representation in the table and no reader has to test for both.
  return trimmed === "" ? null : trimmed;
}

function paidFor(owedId) {
  return db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS paid FROM owed_payments WHERE owed_id = ? AND status = 'live'")
    .get(owedId).paid;
}

// Every row this module hands out carries `paid` and `balance` already worked
// out, so no caller anywhere -- server, screen, or a later phase -- has a reason
// to compute either one for itself. The correlated subquery is the same shape
// GET /api/reports/outstanding-balances uses on the customer side, and at this
// app's scale the row count is shop-scale, not report-scale.
const LIST_SQL = `
  SELECT o.*,
         COALESCE((SELECT SUM(amount) FROM owed_payments
                    WHERE owed_id = o.id AND status = 'live'), 0) AS paid
    FROM owed o`;

function withBalance(row) {
  if (!row) return null;
  const paid = Number(row.paid) || 0;
  return Object.assign({}, row, { paid, balance: Number(row.amount) - paid });
}

// Display order is insertion order, like tasks: the operator adds entries in
// the order he thinks of them, and with a handful of rows that is findable and
// stable. Sorting by balance would be defensible on a long list, but a row that
// jumps position the moment he corrects its amount is disorienting on a screen
// whose whole point is that he can correct things.
//
// Archived rows are left out unless asked for -- the screen asks for them only
// when "Show removed entries" is ticked.
function listOwed(options) {
  const includeArchived = !!(options && options.includeArchived);
  const sql = LIST_SQL + (includeArchived ? "" : " WHERE o.archived = 0") + " ORDER BY o.id";
  return db.prepare(sql).all().map(withBalance);
}

function getOwed(id) {
  return withBalance(db.prepare(LIST_SQL + " WHERE o.id = ?").get(id)) || null;
}

// Payments oldest first, cancelled ones included: an undone payment stays
// visible so the operator can see that he undid it, rather than watching a row
// vanish and wondering whether he imagined it.
function paymentsForOwed(owedId) {
  return db.prepare("SELECT * FROM owed_payments WHERE owed_id = ? ORDER BY paid_on, id").all(owedId);
}

// The one place the headline figures come from. Anything that shows a total
// reads this, so no two places can disagree -- not because anything checks
// that they agree, but because there is only one of them. Archived entries are out of every figure here, the
// same way they are out of the list.
//
// `pct` is returned rather than left to the caller for the same reason the
// margin cards read marginPct off the payload instead of recomputing it:
// the arithmetic belongs on the side that owns the numbers. It is null, not
// zero, when nothing is owed at all -- a bar drawn from no denominator would be
// a claim the data cannot support.
function owedTotals() {
  const rows = listOwed();
  const amount = rows.reduce((a, r) => a + Number(r.amount), 0);
  const paid = rows.reduce((a, r) => a + r.paid, 0);
  return {
    entries: rows.length,
    settled: rows.filter((r) => r.balance <= EPSILON).length,
    amount,
    paid,
    balance: amount - paid,
    pct: amount > 0 ? (paid / amount) * 100 : null,
  };
}

// The only function permitted to INSERT into owed.
const createOwed = db.transaction(function createOwed(fields) {
  const f = fields || {};
  const who = cleanWho(f.who);
  const amount = cleanAmount(f.amount, "The amount owed");
  const note = cleanNote(f.note);
  const at = nowISO();
  const info = db
    .prepare("INSERT INTO owed (who, amount, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(who, amount, note, at, at);
  return getOwed(info.lastInsertRowid);
});

// The single writer for who, amount, note and archived. Every field is optional
// and they are handled independently, because the screen saves them
// independently -- leaving the name box sends {who}, leaving the amount box
// sends {amount}, the Remove button sends {archived}. Sending nothing at all is
// a caller bug rather than an empty-but-valid update, so it is rejected rather
// than silently moving updated_at, deliberately.
//
// THE SECOND HALF OF THE GUARD LIVES HERE. Lowering `amount` below what has
// already been paid would produce a negative balance without the payment writer
// ever being called, so the same comparison runs on this path too. The message
// tells him what the floor is and what to do instead, because the honest fix is
// usually to undo a payment he mis-keyed, not to fight the amount.
const updateOwed = db.transaction(function updateOwed(id, fields) {
  const row = db.prepare("SELECT * FROM owed WHERE id = ?").get(id);
  if (!row) {
    throw new Error("That entry is no longer there. Reload the page and try again.");
  }

  // hasOwnProperty rather than a truthiness check: clearing a note sends
  // note:"" and restoring sends archived:false, and both are real edits that
  // have to be told apart from "this key was not in the request at all".
  const has = (k) => Object.prototype.hasOwnProperty.call(fields, k);
  if (!has("who") && !has("amount") && !has("note") && !has("archived")) {
    throw new Error("Nothing was sent to change. Reload the page and try again.");
  }

  const who = has("who") ? cleanWho(fields.who) : row.who;
  const amount = has("amount") ? cleanAmount(fields.amount, "The amount owed") : Number(row.amount);
  const note = has("note") ? cleanNote(fields.note) : row.note;
  // Coerced the way items.archived and tasks.archived are coerced, so all three
  // archive flags in this database behave identically.
  const archived = has("archived") ? (fields.archived ? 1 : 0) : row.archived;

  if (has("amount")) {
    const paid = paidFor(id);
    if (exceeds(paid, amount)) {
      throw new Error(
        `You have already paid Rs ${shared.inr(paid, true)} to ${row.who}, so the amount owed cannot be set ` +
          `lower than that. Nothing has been changed. If one of those payments was typed wrongly, undo it first, ` +
          `then change this amount.`
      );
    }
  }

  const at = nowISO();
  db.prepare("UPDATE owed SET who = ?, amount = ?, note = ?, archived = ?, updated_at = ? WHERE id = ?").run(
    who,
    amount,
    note,
    archived,
    at,
    id
  );
  return getOwed(id);
});

// The only function permitted to write owed_payments. Append-only, exactly like
// src/payments.js's recordPayment(): there is no updateOwedPayment(). A payment
// typed wrongly is undone and re-entered, so the record shows what happened
// rather than quietly becoming a different number.
//
// THE FIRST HALF OF THE GUARD LIVES HERE, and it is the same comparison
// updateOwed() runs. Payments already recorded plus this one may not exceed the
// amount owed. Blocked rather than warned about, matching the decision recorded
// for Phase 4: a warning on this operator's screen is a warning he will click
// past.
//
// An archived entry can still take a payment. Archiving is a housekeeping
// gesture on a screen -- it hides a row from the list -- and it must not be able
// to fail a real payment that really went out.
const recordOwedPayment = db.transaction(function recordOwedPayment(owedId, payment) {
  const row = db.prepare("SELECT * FROM owed WHERE id = ?").get(owedId);
  if (!row) {
    throw new Error("That entry is no longer there. Reload the page and try again.");
  }

  const p = payment || {};
  const amount = cleanAmount(p.amount, "The amount paid");
  if (!p.mode) throw new Error("Choose how it was paid, then try again.");

  const alreadyPaid = paidFor(owedId);
  const amountOwed = Number(row.amount);
  if (exceeds(alreadyPaid + amount, amountOwed)) {
    throw new Error(
      `That is more than is owed. ${row.who} is owed Rs ${shared.inr(amountOwed, true)}, and the payments ` +
        `entered would come to Rs ${shared.inr(alreadyPaid + amount, true)}. Nothing has been saved -- check ` +
        `the amount and try again.`
    );
  }

  const at = nowISO();
  const paidOn = p.paid_on || shared.todayISO();
  const info = db
    .prepare(
      `INSERT INTO owed_payments (owed_id, amount, mode, reference, paid_on, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(owedId, amount, p.mode, p.reference || null, paidOn, p.note || null, at);

  return db.prepare("SELECT * FROM owed_payments WHERE id = ?").get(info.lastInsertRowid);
});

// Undo. Flags the row rather than deleting it, exactly as
// cancelPaymentsForDocument() does on the customer side: what was recorded and
// then withdrawn is itself a fact worth keeping, and the operator seeing his own
// correction sitting there is the point.
//
// There is no un-cancel. Undoing an undo is one more state to explain on a
// screen that is meant to be obvious; the honest gesture is to enter the payment
// again.
const cancelOwedPayment = db.transaction(function cancelOwedPayment(paymentId) {
  const row = db.prepare("SELECT * FROM owed_payments WHERE id = ?").get(paymentId);
  if (!row) {
    throw new Error("That payment is no longer there. Reload the page and try again.");
  }
  if (row.status === "cancelled") {
    throw new Error("That payment has already been undone. Reload the page to see where things stand.");
  }
  const at = nowISO();
  db.prepare("UPDATE owed_payments SET status = 'cancelled', cancelled_at = ? WHERE id = ?").run(at, paymentId);
  return db.prepare("SELECT * FROM owed_payments WHERE id = ?").get(paymentId);
});

module.exports = {
  listOwed,
  getOwed,
  paymentsForOwed,
  owedTotals,
  createOwed,
  updateOwed,
  recordOwedPayment,
  cancelOwedPayment,
  EPSILON,
  MAX_WHO,
  MAX_NOTE,
};
