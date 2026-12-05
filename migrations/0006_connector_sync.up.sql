-- D1: movements brought by a live connector keep source = 'import' (same dedupe and
-- reports as files) and point at the sync run that created them.
ALTER TABLE ledger_movements ADD COLUMN sync_run_id INTEGER;
CREATE INDEX idx_ledger_movements_sync_run ON ledger_movements(sync_run_id);

-- First date to ask the provider for, per mapped account (avoids re-importing what
-- already came from statements). NULL = provider's maximum history.
ALTER TABLE connection_accounts ADD COLUMN sync_from TEXT
  CHECK (sync_from IS NULL OR sync_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]');
