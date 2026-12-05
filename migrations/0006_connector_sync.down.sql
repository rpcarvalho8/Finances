ALTER TABLE connection_accounts DROP COLUMN sync_from;
DROP INDEX IF EXISTS idx_ledger_movements_sync_run;
ALTER TABLE ledger_movements DROP COLUMN sync_run_id;
