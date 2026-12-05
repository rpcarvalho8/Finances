/**
 * Runs a connector and writes what it returns into the ledger (D1).
 *
 * - Only accounts mapped in connection_accounts are read and written.
 * - Each account is read from: last movement brought by a sync − 10 days (overlap),
 *   or its sync_from, or two years back (the bank caps this).
 * - Dedupe: the provider's transaction id when it has one, else the same content key
 *   as file imports. UNIQUE(account_id, dedupe_key) is the last line of defence.
 * - Movements keep source = 'import' and point at the sync run (sync_run_id).
 */
import { getDb } from '../db'
import { createAccount, LedgerError, type AccountKind, type View } from '../ledger'
import { dedupeKeys } from '../import/pipeline'
import type { ParsedRow } from '../import/types'
import { EbApiError } from './enablebanking/client'
import { getConnector } from './registry'
import { assertCanManage, expireConnections, finishSyncRun, getConnection, getSecrets, setConnectionStatus, startSyncRun } from './store'
import type { FetchRequest, NormalizedMovement } from './types'

const OVERLAP_DAYS = 10
const DEFAULT_HISTORY_DAYS = 730

const isoDay = (d: Date) => d.toISOString().slice(0, 10)
const addDays = (iso: string, n: number) => isoDay(new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000))

/** Associates an account of the consent with a ledger account of the household. */
export async function mapConsentAccount(
  householdId: number,
  userId: number,
  connectionId: number,
  p: { ref: string; accountId?: number; create?: { view: View; name: string; kind: AccountKind; institution?: string }; syncFrom?: string | null },
  knownRefs: string[],
): Promise<{ accountId: number; syncFrom: string | null }> {
  await assertCanManage(householdId, userId, connectionId)
  if (!knownRefs.includes(p.ref)) throw new LedgerError('Conta não faz parte deste consentimento', 404)
  if (p.syncFrom != null && !/^\d{4}-\d{2}-\d{2}$/.test(p.syncFrom)) throw new LedgerError('Data inicial inválida', 400)
  let accountId: number
  if (p.create) accountId = await createAccount(householdId, p.create)
  else if (p.accountId) {
    const r = await getDb().execute({ sql: `SELECT id FROM ledger_accounts WHERE id = ? AND household_id = ? AND archived_at IS NULL`, args: [p.accountId, householdId] })
    if (!r.rows[0]) throw new LedgerError('Conta não encontrada', 404)
    accountId = p.accountId
  } else throw new LedgerError('Escolhe a conta de destino', 400)

  // Default start: the day after the last movement already in that account (e.g. from statements).
  let syncFrom = p.syncFrom ?? null
  if (p.syncFrom === undefined) {
    const last = await getDb().execute({ sql: `SELECT max(booked_on) AS d FROM ledger_movements WHERE account_id = ? AND household_id = ?`, args: [accountId, householdId] })
    syncFrom = last.rows[0]?.d ? addDays(String(last.rows[0].d), 1) : null
  }
  await getDb().execute({
    sql: `INSERT INTO connection_accounts (connection_id, external_ref_hash, account_id, sync_from) VALUES (?, ?, ?, ?)
          ON CONFLICT(connection_id, external_ref_hash) DO UPDATE SET account_id = excluded.account_id, sync_from = excluded.sync_from`,
    args: [connectionId, p.ref, accountId, syncFrom],
  })
  return { accountId, syncFrom }
}

export async function unmapConsentAccount(householdId: number, userId: number, connectionId: number, ref: string): Promise<void> {
  await assertCanManage(householdId, userId, connectionId)
  await getDb().execute({ sql: `DELETE FROM connection_accounts WHERE connection_id = ? AND external_ref_hash = ?`, args: [connectionId, ref] })
}

export type SyncResult = { runId: number; status: 'ok' | 'partial' | 'error'; inserted: number; duplicate: number; error: number; warnings: string[] }

function rowKeys(moves: NormalizedMovement[]): string[] {
  // Content keys exactly like file imports, numbered within this account's batch.
  const rows: ParsedRow[] = moves.map((m, i) => ({ line: i + 1, bookedOn: m.bookedOn, valueOn: m.valueOn, description: m.description, amountCents: m.amountCents, balanceCents: null }))
  const content = dedupeKeys(rows)
  return moves.map((m, i) => (m.externalIdHash ? `x:${m.externalIdHash}`.slice(0, 40) : content[i]))
}

export async function syncConnection(householdId: number, userId: number | null, connectionId: number, psu?: FetchRequest['psu'], today = new Date()): Promise<SyncResult> {
  await expireConnections(today)
  const conn = await getConnection(householdId, connectionId)
  const connector = getConnector(conn.connector)
  if (!connector) throw new LedgerError('Conector desconhecido', 400)
  if (conn.status !== 'active') throw new LedgerError(conn.status === 'expired' ? 'O consentimento expirou. Volta a ligar o banco.' : 'A ligação não está ativa', 409)

  const mapped = await getDb().execute({ sql: `SELECT external_ref_hash, account_id, sync_from FROM connection_accounts WHERE connection_id = ?`, args: [connectionId] })
  if (!mapped.rows.length) throw new LedgerError('Associa primeiro as contas do banco às contas da app', 409)

  const accounts: FetchRequest['accounts'] = []
  const target = new Map<string, number>()
  for (const r of mapped.rows) {
    const accountId = Number(r.account_id)
    const ref = String(r.external_ref_hash)
    target.set(ref, accountId)
    const last = await getDb().execute({ sql: `SELECT max(booked_on) AS d FROM ledger_movements WHERE account_id = ? AND sync_run_id IN (SELECT id FROM sync_runs WHERE connection_id = ?)`, args: [accountId, connectionId] })
    const floor = r.sync_from ? String(r.sync_from) : addDays(isoDay(today), -DEFAULT_HISTORY_DAYS)
    const since = last.rows[0]?.d ? addDays(String(last.rows[0].d), -OVERLAP_DAYS) : floor
    accounts.push({ externalRefHash: ref, since: since < floor ? floor : since })
  }

  const runId = await startSyncRun(householdId, userId, connectionId, accounts.map((a) => a.since).sort()[0] ?? null)
  let batch
  try {
    batch = await connector.fetch({ connectionId, connector: conn.connector, householdId, secrets: await getSecrets(householdId, connectionId) }, { accounts, psu })
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Erro desconhecido'
    await finishSyncRun(householdId, runId, { status: 'error', report: { error: msg } })
    const authFailed = e instanceof EbApiError && (e.status === 401 || e.status === 403)
    await setConnectionStatus(householdId, connectionId, { status: authFailed ? 'expired' : 'active', lastError: msg })
    return { runId, status: 'error', inserted: 0, duplicate: 0, error: 0, warnings: [msg] }
  }

  const byAccount = new Map<string, NormalizedMovement[]>()
  for (const m of batch.movements) {
    if (!target.has(m.accountRefHash)) continue
    byAccount.set(m.accountRefHash, [...(byAccount.get(m.accountRefHash) ?? []), m])
  }
  let inserted = 0
  let total = 0
  const warnings = [...batch.warnings]
  const tx = await getDb().transaction('write')
  try {
    for (const [ref, moves] of Array.from(byAccount.entries())) {
      const accountId = target.get(ref) as number
      const sorted = [...moves].sort((a, b) => (a.bookedOn < b.bookedOn ? -1 : a.bookedOn > b.bookedOn ? 1 : 0))
      const keys = rowKeys(sorted)
      for (let i = 0; i < sorted.length; i++) {
        const m = sorted[i]
        if (m.currency !== 'EUR') {
          warnings.push(`Movimento em ${m.currency} ignorado (só EUR por agora).`)
          continue
        }
        total++
        const res = await tx.execute({
          sql: `INSERT OR IGNORE INTO ledger_movements
                  (household_id, account_id, booked_on, value_on, description, amount_cents, currency, kind, category_id, dedupe_key, source, created_by_user_id, sync_run_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM ledger_categories WHERE household_id = ? AND name = ?), ?, 'import', ?, ?)`,
          args: [
            householdId, accountId, m.bookedOn, m.valueOn, m.description, m.amountCents, m.currency,
            m.kind ?? (m.amountCents < 0 ? 'expense' : 'income'),
            householdId, m.category ?? null,
            keys[i], userId, runId,
          ],
        })
        inserted += res.rowsAffected
      }
    }
    await tx.commit()
  } catch (e) {
    await tx.rollback().catch(() => {})
    const msg = e instanceof Error ? e.message : 'Erro ao gravar'
    tx.close()
    await finishSyncRun(householdId, runId, { status: 'error', report: { error: msg } })
    throw e
  }
  tx.close()
  const uniqueWarnings = warnings.filter((w, i) => warnings.indexOf(w) === i).slice(0, 50)
  const status = uniqueWarnings.length ? 'partial' : 'ok'
  const balances = batch.accounts.map((a) => ({ ref: a.externalRefHash, balance_cents: a.balanceCents ?? null }))
  await finishSyncRun(householdId, runId, { status, total, inserted, duplicate: total - inserted, report: { warnings: uniqueWarnings, balances } })
  if (batch.consentExpiresAt) await setConnectionStatus(householdId, connectionId, { status: 'active', consentExpiresAt: batch.consentExpiresAt })
  return { runId, status, inserted, duplicate: total - inserted, error: 0, warnings: uniqueWarnings }
}
