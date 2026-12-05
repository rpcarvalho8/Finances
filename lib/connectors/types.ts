/**
 * Live connectors (phase D). A connector reads data from an external source
 * (bank via PSD2, exchange via read-only API key) and returns it normalised.
 * The rest of the app (dedupe, categories, dashboard) does not know where it came from.
 *
 * Rules every connector follows:
 * - Read only: no payments, transfers, orders or withdrawals, ever.
 * - Secrets come from the vault (lib/connectors/store.ts) and stay on the server.
 * - Money in integer cents + ISO currency, as everywhere else (lib/money.ts).
 * - External account ids are never stored in clear: only a hash (externalRefHash).
 */
import type { AccountKind, MovementKind } from '../ledger'

export type ConnectorKind = 'bank' | 'meal_card' | 'broker' | 'exchange'
export type ConnectorAuth = 'psd2_consent' | 'api_key'
export type ConnectorCapability = 'accounts' | 'balances' | 'movements' | 'positions'

export type ConnectionStatus = 'pending' | 'active' | 'expired' | 'revoked' | 'error'

/** What a connector receives when it runs: ids and decrypted secrets, server-side only. */
export type ConnectionContext = {
  connectionId: number
  connector: string
  householdId: number
  /** Decrypted secrets of this connection, by name. Never send to the client or log. */
  secrets: Readonly<Record<string, string>>
}

export type NormalizedAccount = {
  /** Hash of the provider's account id / IBAN (see hashExternalRef). */
  externalRefHash: string
  /** Display name, e.g. "Conta Simples ···4567". Never the full IBAN. */
  name: string
  currency: string
  kind?: AccountKind
  /** Balance at fetch time, in cents, when the source gives it. */
  balanceCents?: number | null
}

export type NormalizedMovement = {
  accountRefHash: string
  /** Provider's transaction id, hashed, when it has a stable one (better dedupe than content). */
  externalIdHash?: string | null
  bookedOn: string
  valueOn: string | null
  description: string
  amountCents: number
  currency: string
  kind?: MovementKind
  category?: string
}

export type NormalizedPosition = {
  accountRefHash: string
  symbol: string
  /** Quantity as a decimal string (crypto has many decimals; no floats). */
  quantity: string
  valueCents?: number | null
  currency: string
}

export type NormalizedBatch = {
  accounts: NormalizedAccount[]
  movements: NormalizedMovement[]
  positions: NormalizedPosition[]
  warnings: string[]
  /** When the provider says the consent/key stops working (ISO datetime), if known. */
  consentExpiresAt?: string | null
}

export interface Connector {
  /** Stable id stored in connections.connector, e.g. 'enablebanking', 'okx'. */
  id: string
  label: string
  kind: ConnectorKind
  auth: ConnectorAuth
  capabilities: ConnectorCapability[]
  /** Names of the secrets this connector needs in the vault (e.g. ['session_id']). */
  secretNames: string[]
  /** Read-only fetch of the requested accounts, each from its own start date. */
  fetch(ctx: ConnectionContext, req: FetchRequest): Promise<NormalizedBatch>
}

export type FetchRequest = {
  /** Accounts to read (by hash) and the first booking date to ask for (YYYY-MM-DD). */
  accounts: Array<{ externalRefHash: string; since: string }>
  /** Present when a person started the sync (PSD2: banks allow more calls then). */
  psu?: { ipAddress?: string | null; userAgent?: string | null } | null
}
