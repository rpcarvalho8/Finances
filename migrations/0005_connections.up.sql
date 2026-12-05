-- D0: live connectors (Enable Banking, OKX, …). Read-only access only.
-- Secrets never live in these tables in clear: connection_secrets holds AES-256-GCM
-- ciphertext; the master key stays outside the database (lib/secrets.ts).

-- One link between a household member (or the household) and an external source.
CREATE TABLE connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT, -- who consented / owns the key; only they revoke
  connector TEXT NOT NULL CHECK (length(connector) BETWEEN 1 AND 64), -- e.g. 'enablebanking', 'okx'
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 100),         -- e.g. 'ActivoBank (Rui)'
  institution TEXT,                                                    -- ASPSP / exchange name, display only
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'expired', 'revoked', 'error')),
  consent_expires_at TEXT,   -- ISO datetime; the app warns before this
  last_sync_at TEXT,
  last_error TEXT,
  created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_connections_household ON connections(household_id);

-- Encrypted secrets of a connection (session ids, API keys…). One row per name.
CREATE TABLE connection_secrets (
  connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  ciphertext TEXT NOT NULL CHECK (ciphertext GLOB 'v1:*'), -- never plaintext
  key_id TEXT NOT NULL,       -- fingerprint of the master key used (detects a wrong/rotated key)
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (connection_id, name)
);

-- Which external account maps to which ledger account (hash of the external id only).
CREATE TABLE connection_accounts (
  connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  external_ref_hash TEXT NOT NULL CHECK (length(external_ref_hash) BETWEEN 16 AND 64),
  account_id INTEGER NOT NULL REFERENCES ledger_accounts(id) ON DELETE RESTRICT,
  label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (connection_id, external_ref_hash)
);
CREATE INDEX idx_connection_accounts_account ON connection_accounts(account_id);

-- A connection account must belong to the connection's household.
CREATE TRIGGER connection_accounts_same_household_ins BEFORE INSERT ON connection_accounts
WHEN (SELECT household_id FROM ledger_accounts WHERE id = NEW.account_id)
  IS NOT (SELECT household_id FROM connections WHERE id = NEW.connection_id)
BEGIN SELECT RAISE(ABORT, 'connection account household mismatch'); END;
CREATE TRIGGER connection_accounts_same_household_upd BEFORE UPDATE OF connection_id, account_id ON connection_accounts
WHEN (SELECT household_id FROM ledger_accounts WHERE id = NEW.account_id)
  IS NOT (SELECT household_id FROM connections WHERE id = NEW.connection_id)
BEGIN SELECT RAISE(ABORT, 'connection account household mismatch'); END;

-- One row per synchronisation attempt (audit + error report).
CREATE TABLE sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'partial', 'error')),
  since TEXT,
  rows_total INTEGER NOT NULL DEFAULT 0,
  rows_inserted INTEGER NOT NULL DEFAULT 0,
  rows_duplicate INTEGER NOT NULL DEFAULT 0,
  rows_error INTEGER NOT NULL DEFAULT 0,
  report_json TEXT,
  started_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE INDEX idx_sync_runs_connection ON sync_runs(connection_id, started_at);
