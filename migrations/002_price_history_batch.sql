-- Groups the price_history rows written by one bulk revision so it can be
-- undone as a unit. NULL for every ordinary single-item price change.
ALTER TABLE price_history ADD COLUMN batch_id TEXT;
CREATE INDEX idx_ph_batch ON price_history(batch_id);
