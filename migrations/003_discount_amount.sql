-- Lets an operator enter a discount as a flat rupee amount instead of always
-- a percentage (build-log.md, 11 Aug 2026 feedback pass) — "Rs 50 off on a
-- Rs 1,600 tyre" was being converted to a percentage by hand, which is how
-- errors happen. discount_value is the raw number the operator typed (a
-- percent for 'pct', a rupee amount for 'amount'); discount_pct stays for
-- backward compatibility (existing rows keep their meaning) but is no
-- longer the source of truth for tax math or reprinting once this ships —
-- see src/lib/shared.js's totals() and public/app.js's draftFromDocument().
ALTER TABLE documents ADD COLUMN discount_type TEXT NOT NULL DEFAULT 'pct' CHECK (discount_type IN ('pct','amount'));
ALTER TABLE documents ADD COLUMN discount_value REAL NOT NULL DEFAULT 0;
UPDATE documents SET discount_value = discount_pct;
