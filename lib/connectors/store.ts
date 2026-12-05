/**
 * Persistence for live connectors (D0): connections, their encrypted secrets and
 * the log of synchronisations. Everything is scoped by the session's household;
 * callers pass ids that come from the session, never from the client.
 *
 * Who may do what:
 * - Every household member sees every connection's status (never its secrets).
 * - A personal connection (owner_user_id set) is managed and revoked only by its owner.
 * - A joint connection (owner_user_id NULL) can be managed by any member.
 */
import { getDb } from '../db'
import { LedgerError } from '../ledger'
import { decryptSecret, encryptSecret, loadMasterKey, type MasterKey } from '../secrets'
import { getConnector } from './registry'
import type { ConnectionStatus } from './types'

/** Days before consent expiry from which the app warns. */
export const EXPIRY_WARNING_DAYS = 14
const SECRET_NAME = /^[a-z][a-z0-9_]{0,63}$/

export { hashExternalRef } from './refs'

const aadFor = (connectionId: number, name: string) => `finance-os/connection/${connectionId}/${name}`

export type ConnectionRow = {
  id: number
  connector: string
  label: string
  institution: string | null
  ownerUserId: number | null
  status: ConnectionStatus
  consentExpiresAt: string | null
  expiresSoon: boolean
  lastSyncAt: string | null
  lastError: string | null
  /** Names of the stored secrets (never their values). */
  secretNames: string[]
  canManage: boolean
}

type Raw = Record<string, unknown>

function toRow(r: Raw, userId: number, secretNames: string[], now: Date): ConnectionRow {
  const owner = r.owner_user_id === null ? null : Number(r.owner_user_id)
  const expires = r.consent_expires_at === null ? null : String(r.consent_expires_at)
  const expiresSoon = expires !== null && new Date(expires).getTime() - now.getTime() < EXPIRY_WARNING_DAYS * 86_400_000
  return {
    id: Number(r.id),
    connector: String(r.connector),
    label: String(r.label),
    institution: r.institution === null ? null : String(r.institution),
    ownerUserId: owner,
    status: String(r.status) as ConnectionStatus,
    consentExpiresAt: expires,
    expiresSoon,
    lastSyncAt: r.last_sync_at === null ? null : String(r.last_sync_at),
    lastError: r.last_error === null ? null : String(r.last_error),
    secretNames,
    canManage: owner === null || owner === userId,
  }
}

async function loadConnection(householdId: number, connectionId: number): Promise<Raw> {
  const { rows } = await getDb().execute({
    sql: `SELECT * FROM connections WHERE id = ? AND household_id = ?`,
    args: [connectionId, householdId],
  })
  if (!rows[0]) throw new LedgerError('Ligação não encontrada', 404)
  return rows[0] as unknown as Raw
}

async function loadManageable(householdId: number, userId: number, connectionId: number): Promise<Raw> {
  const c = await loadConnection(householdId, connectionId)
  if (c.owner_user_id !== null && Number(c.owner_user_id) !== userId) {
    throw new LedgerError('Só o dono desta ligação a pode alterar', 403)
  }
  return c
}

export async function createConnection(
  householdId: number,
  userId: number,
  c: { connector: string; label: string; institution?: string | null; personal: boolean },
): Promise<number> {
  if (!getConnector(c.connector)) throw new LedgerError('Conector desconhecido', 400)
  const label = c.label.trim()
  if (!label || label.length > 100) throw new LedgerError('Nome da ligação inválido', 400)
  const r = await getDb().execute({
    sql: `INSERT INTO connections (household_id, owner_user_id, connector, label, institution, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?)`,
    args: [householdId, c.personal ? userId : null, c.connector, label, c.institution?.trim().slice(0, 100) || null, userId],
  })
  return Number(r.lastInsertRowid)
}

/** Status of every connection of the household. Contains no secret values. */
export async function listConnections(householdId: number, userId: number, now = new Date()): Promise<ConnectionRow[]> {
  const { rows } = await getDb().execute({
    sql: `SELECT * FROM connections WHERE household_id = ? ORDER BY created_at, id`,
    args: [householdId],
  })
  const names = await getDb().execute({
    sql: `SELECT s.connection_id, s.name FROM connection_secrets s JOIN connections c ON c.id = s.connection_id WHERE c.household_id = ? ORDER BY s.name`,
    args: [householdId],
  })
  const byConn = new Map<number, string[]>()
  for (const n of names.rows) {
    const id = Number(n.connection_id)
    byConn.set(id, [...(byConn.get(id) ?? []), String(n.name)])
  }
  return rows.map((r) => toRow(r as unknown as Raw, userId, byConn.get(Number(r.id)) ?? [], now))
}

/** Stores (or replaces) one encrypted secret of a connection. */
export async function setSecret(
  householdId: number,
  userId: number,
  connectionId: number,
  name: string,
  value: string,
  mk: MasterKey = loadMasterKey(),
): Promise<void> {
  if (!SECRET_NAME.test(name)) throw new LedgerError('Nome de segredo inválido', 400)
  if (!value) throw new LedgerError('Segredo vazio', 400)
  const c = await loadManageable(householdId, userId, connectionId)
  if (c.status === 'revoked') throw new LedgerError('Ligação revogada', 409)
  await getDb().execute({
    sql: `INSERT INTO connection_secrets (connection_id, name, ciphertext, key_id) VALUES (?, ?, ?, ?)
          ON CONFLICT(connection_id, name) DO UPDATE SET ciphertext = excluded.ciphertext, key_id = excluded.key_id, updated_at = datetime('now')`,
    args: [connectionId, name, encryptSecret(value, aadFor(connectionId, name), mk), mk.id],
  })
}

/**
 * Decrypted secrets of a connection, for the connector run on the server.
 * Never return this from an API route.
 */
export async function getSecrets(householdId: number, connectionId: number, mk: MasterKey = loadMasterKey()): Promise<Record<string, string>> {
  const c = await loadConnection(householdId, connectionId)
  if (c.status === 'revoked') throw new LedgerError('Ligação revogada', 409)
  const { rows } = await getDb().execute({ sql: `SELECT name, ciphertext FROM connection_secrets WHERE connection_id = ?`, args: [connectionId] })
  const out: Record<string, string> = {}
  for (const r of rows) out[String(r.name)] = decryptSecret(String(r.ciphertext), aadFor(connectionId, String(r.name)), mk)
  return out
}

export async function deleteSecret(householdId: number, connectionId: number, name: string): Promise<void> {
  await loadConnection(householdId, connectionId)
  await getDb().execute({ sql: `DELETE FROM connection_secrets WHERE connection_id = ? AND name = ?`, args: [connectionId, name] })
}

/** Raw connection row of the household (no secrets). */
export async function getConnection(householdId: number, connectionId: number): Promise<{ id: number; connector: string; label: string; ownerUserId: number | null; status: ConnectionStatus; createdAt: string; consentExpiresAt: string | null }> {
  const c = await loadConnection(householdId, connectionId)
  return {
    id: Number(c.id),
    connector: String(c.connector),
    label: String(c.label),
    ownerUserId: c.owner_user_id === null ? null : Number(c.owner_user_id),
    status: String(c.status) as ConnectionStatus,
    createdAt: String(c.created_at),
    consentExpiresAt: c.consent_expires_at === null ? null : String(c.consent_expires_at),
  }
}

/** Throws 403 unless the user may manage this connection (owner, or any member for a joint one). */
export async function assertCanManage(householdId: number, userId: number, connectionId: number): Promise<void> {
  await loadManageable(householdId, userId, connectionId)
}

/** Revokes a connection: its secrets are deleted at once; history (sync runs, movements) stays. */
export async function revokeConnection(householdId: number, userId: number, connectionId: number): Promise<void> {
  await loadManageable(householdId, userId, connectionId)
  const tx = await getDb().transaction('write')
  try {
    await tx.execute({ sql: `DELETE FROM connection_secrets WHERE connection_id = ?`, args: [connectionId] })
    await tx.execute({
      sql: `UPDATE connections SET status = 'revoked', updated_at = datetime('now') WHERE id = ? AND household_id = ?`,
      args: [connectionId, householdId],
    })
    await tx.commit()
  } catch (e) {
    await tx.rollback().catch(() => {})
    throw e
  } finally {
    tx.close()
  }
}

export async function setConnectionStatus(
  householdId: number,
  connectionId: number,
  p: { status: Exclude<ConnectionStatus, 'revoked'>; consentExpiresAt?: string | null; lastError?: string | null },
): Promise<void> {
  const c = await loadConnection(householdId, connectionId)
  if (c.status === 'revoked') throw new LedgerError('Ligação revogada', 409)
  await getDb().execute({
    sql: `UPDATE connections SET status = ?, consent_expires_at = coalesce(?, consent_expires_at), last_error = ?, updated_at = datetime('now')
          WHERE id = ? AND household_id = ?`,
    args: [p.status, p.consentExpiresAt ?? null, p.lastError?.slice(0, 500) ?? null, connectionId, householdId],
  })
}

/** Marks active connections whose consent has passed as expired. Returns how many changed. */
export async function expireConnections(now = new Date()): Promise<number> {
  const r = await getDb().execute({
    sql: `UPDATE connections SET status = 'expired', updated_at = datetime('now')
          WHERE status = 'active' AND consent_expires_at IS NOT NULL AND consent_expires_at <= ?`,
    args: [now.toISOString()],
  })
  return r.rowsAffected
}

export async function startSyncRun(householdId: number, userId: number | null, connectionId: number, since: string | null): Promise<number> {
  const c = await loadConnection(householdId, connectionId)
  if (c.status !== 'active') throw new LedgerError('A ligação não está ativa', 409)
  const r = await getDb().execute({
    sql: `INSERT INTO sync_runs (connection_id, household_id, since, started_by_user_id) VALUES (?, ?, ?, ?)`,
    args: [connectionId, householdId, since, userId],
  })
  return Number(r.lastInsertRowid)
}

export async function finishSyncRun(
  householdId: number,
  runId: number,
  p: { status: 'ok' | 'partial' | 'error'; total?: number; inserted?: number; duplicate?: number; error?: number; report?: unknown },
): Promise<void> {
  const tx = await getDb().transaction('write')
  try {
    const r = await tx.execute({
      sql: `UPDATE sync_runs SET status = ?, rows_total = ?, rows_inserted = ?, rows_duplicate = ?, rows_error = ?, report_json = ?, finished_at = datetime('now')
            WHERE id = ? AND household_id = ? AND status = 'running'`,
      args: [p.status, p.total ?? 0, p.inserted ?? 0, p.duplicate ?? 0, p.error ?? 0, p.report === undefined ? null : JSON.stringify(p.report).slice(0, 20_000), runId, householdId],
    })
    if (r.rowsAffected !== 1) throw new LedgerError('Sincronização não encontrada ou já terminada', 404)
    if (p.status !== 'error') {
      await tx.execute({
        sql: `UPDATE connections SET last_sync_at = datetime('now'), last_error = NULL, updated_at = datetime('now')
              WHERE id = (SELECT connection_id FROM sync_runs WHERE id = ?) AND household_id = ?`,
        args: [runId, householdId],
      })
    }
    await tx.commit()
  } catch (e) {
    await tx.rollback().catch(() => {})
    throw e
  } finally {
    tx.close()
  }
}
