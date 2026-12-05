/**
 * PSD2 consent flow with Enable Banking (D1):
 *
 *   1. startBankConsent: creates a 'pending' connection, keeps a random `state`
 *      (encrypted) and returns the bank's authorisation URL.
 *   2. The person authorises in the bank app; the bank redirects to
 *      /api/sync/bank/callback?code=…&state=…
 *   3. completeBankConsent: matches the state within the session's household,
 *      exchanges the code for an Enable Banking session and stores the session id
 *      and account list encrypted. The connection becomes 'active' until valid_until.
 */
import crypto from 'crypto'
import { getDb } from '../../db'
import { LedgerError } from '../../ledger'
import { createConnection, deleteSecret, getConnection, getSecrets, revokeConnection, setConnectionStatus, setSecret, assertCanManage } from '../store'
import { EbApiError, type Psu } from './client'
import { ebClient, storedAccounts } from './index'
import { CONNECTOR_ID, toStoredAccount, type EbSessionAccount } from './normalize'

/** A started consent must come back within this time. */
export const AUTH_TTL_MINUTES = 30
const DEFAULT_CONSENT_DAYS = 90
const MAX_CONSENT_DAYS = 180

export type Aspsp = { name: string; country: string; maxConsentDays: number }

/** Banks available for a country (from Enable Banking). */
export async function listAspsps(country = 'PT'): Promise<Aspsp[]> {
  if (!/^[A-Z]{2}$/.test(country)) throw new LedgerError('País inválido', 400)
  const r = await ebClient().request<{ aspsps?: Array<{ name?: string; country?: string; maximum_consent_validity?: number; psu_types?: string[] }> }>('GET', '/aspsps', {
    query: { country, psu_type: 'personal', service: 'AIS' },
  })
  return (r.aspsps ?? [])
    .filter((a) => typeof a.name === 'string' && (!a.psu_types || a.psu_types.includes('personal')))
    .map((a) => ({
      name: String(a.name),
      country: String(a.country ?? country),
      maxConsentDays: Math.min(MAX_CONSENT_DAYS, Math.max(1, Math.floor((a.maximum_consent_validity ?? DEFAULT_CONSENT_DAYS * 86400) / 86400))),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt'))
}

export async function startBankConsent(
  householdId: number,
  userId: number,
  p: { aspspName: string; country: string; label?: string | null; personal: boolean; psu?: Psu },
): Promise<{ connectionId: number; url: string }> {
  const aspsp = (await listAspsps(p.country)).find((a) => a.name === p.aspspName)
  if (!aspsp) throw new LedgerError('Banco não disponível no Enable Banking', 400)
  const client = ebClient()
  const id = await createConnection(householdId, userId, {
    connector: CONNECTOR_ID,
    label: (p.label?.trim() || aspsp.name).slice(0, 100),
    institution: aspsp.name,
    personal: p.personal,
  })
  const state = crypto.randomBytes(32).toString('base64url')
  await setSecret(householdId, userId, id, 'auth_state', state)
  const validUntil = new Date(Date.now() + aspsp.maxConsentDays * 86_400_000).toISOString()
  try {
    const r = await client.request<{ url?: string }>('POST', '/auth', {
      body: { access: { valid_until: validUntil }, aspsp: { name: aspsp.name, country: aspsp.country }, state, redirect_url: client.redirectUri, psu_type: 'personal' },
      psu: p.psu,
    })
    if (!r.url || !/^https:\/\//.test(r.url)) throw new LedgerError('Resposta inesperada do Enable Banking', 502)
    return { connectionId: id, url: r.url }
  } catch (e) {
    await setConnectionStatus(householdId, id, { status: 'error', lastError: e instanceof Error ? e.message : 'Erro' })
    throw e instanceof EbApiError ? new LedgerError(e.message, 502) : e
  }
}

/** Finds the pending connection whose state matches (constant-time), within the household. */
async function findPending(householdId: number, state: string): Promise<number | null> {
  const { rows } = await getDb().execute({
    sql: `SELECT id FROM connections WHERE household_id = ? AND connector = ? AND status = 'pending' AND created_at >= datetime('now', ?)`,
    args: [householdId, CONNECTOR_ID, `-${AUTH_TTL_MINUTES} minutes`],
  })
  const want = Buffer.from(state)
  for (const r of rows) {
    const id = Number(r.id)
    const s = (await getSecrets(householdId, id)).auth_state
    if (s && s.length === state.length && crypto.timingSafeEqual(Buffer.from(s), want)) return id
  }
  return null
}

export async function completeBankConsent(householdId: number, userId: number, p: { code: string; state: string; psu?: Psu }): Promise<number> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(p.state)) throw new LedgerError('Pedido de consentimento inválido', 400)
  if (!p.code || p.code.length > 2000) throw new LedgerError('Código de autorização inválido', 400)
  const id = await findPending(householdId, p.state)
  if (id === null) throw new LedgerError('Consentimento não encontrado ou expirado. Volta a começar.', 404)
  await assertCanManage(householdId, userId, id)
  await deleteSecret(householdId, id, 'auth_state') // single use
  try {
    const r = await ebClient().request<{ session_id?: string; accounts?: EbSessionAccount[]; access?: { valid_until?: string } }>('POST', '/sessions', { body: { code: p.code }, psu: p.psu })
    if (!r.session_id) throw new LedgerError('Resposta inesperada do Enable Banking', 502)
    const accounts = (r.accounts ?? []).filter((a) => typeof a?.uid === 'string').map(toStoredAccount)
    await setSecret(householdId, userId, id, 'session_id', r.session_id)
    await setSecret(householdId, userId, id, 'accounts', JSON.stringify(accounts))
    await setConnectionStatus(householdId, id, { status: 'active', consentExpiresAt: r.access?.valid_until ?? null, lastError: null })
    return id
  } catch (e) {
    await setConnectionStatus(householdId, id, { status: 'error', lastError: e instanceof Error ? e.message : 'Erro' })
    throw e instanceof EbApiError ? new LedgerError(e.message, 502) : e
  }
}

/** Marks a pending consent as failed (the bank redirected back with an error). */
export async function failBankConsent(householdId: number, state: string, reason: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(state)) return
  const id = await findPending(householdId, state)
  if (id === null) return
  await deleteSecret(householdId, id, 'auth_state')
  await setConnectionStatus(householdId, id, { status: 'error', lastError: `O banco não autorizou: ${reason.slice(0, 100)}` })
}

/** Accounts covered by the consent (display data only) and where each one goes in the ledger. */
export async function listConsentAccounts(householdId: number, connectionId: number): Promise<Array<{ ref: string; name: string; currency: string; kind: string; accountId: number | null; syncFrom: string | null }>> {
  const c = await getConnection(householdId, connectionId)
  if (c.connector !== CONNECTOR_ID || c.status === 'revoked' || c.status === 'pending') return []
  const accounts = storedAccounts(await getSecrets(householdId, connectionId))
  const { rows } = await getDb().execute({ sql: `SELECT external_ref_hash, account_id, sync_from FROM connection_accounts WHERE connection_id = ?`, args: [connectionId] })
  const map = new Map(rows.map((r) => [String(r.external_ref_hash), { accountId: Number(r.account_id), syncFrom: r.sync_from === null ? null : String(r.sync_from) }]))
  return accounts.map((a) => ({ ref: a.refHash, name: a.name, currency: a.currency, kind: a.kind, accountId: map.get(a.refHash)?.accountId ?? null, syncFrom: map.get(a.refHash)?.syncFrom ?? null }))
}

/** Revokes locally (secrets deleted) and asks Enable Banking to close the bank consent. */
export async function revokeBankConnection(householdId: number, userId: number, connectionId: number): Promise<void> {
  await assertCanManage(householdId, userId, connectionId)
  const c = await getConnection(householdId, connectionId)
  let sessionId: string | undefined
  if (c.status !== 'revoked') {
    try {
      sessionId = (await getSecrets(householdId, connectionId)).session_id
    } catch {
      /* secrets unreadable: still revoke locally */
    }
  }
  await revokeConnection(householdId, userId, connectionId)
  if (sessionId) {
    try {
      await ebClient().request('DELETE', `/sessions/${encodeURIComponent(sessionId)}`)
    } catch {
      /* best effort: the consent also expires at the bank */
    }
  }
}
