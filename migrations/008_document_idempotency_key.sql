-- Server-side duplicate-submission protection for document creation (Aug
-- 2026 feedback pass, FIX 2). Client-side button-disable alone is not
-- enough -- it is defeated by a page reload or a request the client gave up
-- on but the server actually completed -- so the real guard has to live
-- here: POST /api/documents carries a client-generated key, unique per save
-- attempt (app.js regenerates it only when a fresh draft starts,
-- so a manual retry of the same unsent bill reuses the same key). Two
-- inserts under the same key must never both succeed; src/billing.js's
-- saveDocument() checks for an existing row with the key first and returns
-- it unchanged instead of creating a second document, so the unique index
-- here is a backstop invariant, not the primary mechanism.
-- NULL for every row created before this column existed, and for any
-- caller that sends none -- the partial index only constrains non-null
-- values, so historical rows and key-less callers are both unaffected.
ALTER TABLE documents ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX idx_documents_idempotency_key ON documents(idempotency_key) WHERE idempotency_key IS NOT NULL;
