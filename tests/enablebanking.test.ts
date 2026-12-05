import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

// Synthetic users, a throwaway RSA key and a fake Enable Banking. No real data or keys.
const PW = 'synthetic-password-123'
const ORIGIN = 'https://localhost:3002'
const APP_ID = '00000000-0000-4000-8000-000000000000'

let tmpDir: string
let publicKey: crypto.KeyObject

type Call = { method: string; url: URL; headers: Record<string, string>; body: Record<string, unknown> | null }
let calls: Call[]
let fake: {
  aspsps: Array<Record<string, unknown>>
  accounts: Array<Record<string, unknown>>
  pages: Record<string, Array<{ transactions: unknown[]; continuation_key?: string | null }>>
  failTransactions?: number
}

function fakeFetch(url: string, init: { method: string; headers: Record<string, string>; body?: string }) {
  const u = new URL(url)
  const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null
  calls.push({ method: init.method, url: u, headers: init.headers, body })
  const reply = (status: number, data: unknown) => Promise.resolve({ ok: status < 300, status, json: async () => data, text: async () => JSON.stringify(data) })
  const p = u.pathname
  if (p === '/aspsps') return reply(200, { aspsps: fake.aspsps })
  if (p === '/auth') return reply(200, { url: `https://bank.example.test/consent?state=${(body as { state: string }).state}` })
  if (p === '/sessions' && init.method === 'POST') return reply(200, { session_id: 'sess-1', accounts: fake.accounts, access: { valid_until: '2027-06-01T00:00:00Z' } })
  if (p.startsWith('/sessions/') && init.method === 'DELETE') return reply(200, { message: 'OK' })
  const m = /^\/accounts\/([^/]+)\/(balances|transactions)$/.exec(p)
  if (m && m[2] === 'balances') return reply(200, { balances: [{ balance_type: 'CLBD', balance_amount: { amount: '100.00', currency: 'EUR' } }] })
  if (m && m[2] === 'transactions') {
    if (fake.failTransactions) return reply(fake.failTransactions, { message: 'denied' })
    const pages = fake.pages[decodeURIComponent(m[1])] ?? [{ transactions: [] }]
    const i = Number(u.searchParams.get('continuation_key') ?? 0)
    return reply(200, pages[i])
  }
  return reply(404, { message: 'not found' })
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-os-eb-'))
  process.env.DATABASE_URL = `file:${path.join(tmpDir, 'finance.db')}`
  process.env.FINANCE_OS_MASTER_KEY = crypto.randomBytes(32).toString('hex')
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  publicKey = pair.publicKey
  const keyPath = path.join(tmpDir, 'app.pem')
  fs.writeFileSync(keyPath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  process.env.ENABLE_BANKING_APPLICATION_ID = APP_ID
  process.env.ENABLE_BANKING_PRIVATE_KEY_PATH = keyPath
  process.env.ENABLE_BANKING_REDIRECT_URI = `${ORIGIN}/api/sync/bank/callback`
  calls = []
  fake = {
    aspsps: [
      { name: 'Banco Exemplo', country: 'PT', maximum_consent_validity: 15552000, psu_types: ['personal', 'business'] },
      { name: 'Só Empresas', country: 'PT', psu_types: ['business'] },
    ],
    accounts: [
      { uid: 'uid-a', account_id: { iban: 'PT50000000000000000000001' }, name: 'Conta à ordem', currency: 'EUR', cash_account_type: 'CACC' },
      { uid: 'uid-b', account_id: { iban: 'PT50000000000000000000002' }, name: 'Poupança', currency: 'EUR', cash_account_type: 'SVGS' },
    ],
    pages: {},
  }
  const { setEnableBankingFetch } = await import('@/lib/connectors/enablebanking')
  setEnableBankingFetch(fakeFetch)
  const { migrate } = await import('@/lib/migrate')
  await migrate({ backup: false })
})

afterEach(async () => {
  const { closeDb } = await import('@/lib/db')
  const { resetForeignKeysFlag } = await import('@/lib/auth/session')
  const { setEnableBankingFetch } = await import('@/lib/connectors/enablebanking')
  setEnableBankingFetch(undefined)
  closeDb()
  resetForeignKeysFlag()
  for (const k of ['DATABASE_URL', 'FINANCE_OS_MASTER_KEY', 'ENABLE_BANKING_APPLICATION_ID', 'ENABLE_BANKING_PRIVATE_KEY_PATH', 'ENABLE_BANKING_REDIRECT_URI']) delete process.env[k]
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

async function user(email: string, opts: { newHousehold?: boolean } = {}) {
  const { addUser } = await import('@/lib/auth/users')
  const { createSession } = await import('@/lib/auth/session')
  const { getDb } = await import('@/lib/db')
  const id = await addUser(email.split('@')[0].toUpperCase() + ' Exemplo', email, PW, opts)
  const { token } = await createSession(id, null)
  const hh = Number((await getDb().execute({ sql: `SELECT household_id FROM household_members WHERE user_id = ?`, args: [id] })).rows[0].household_id)
  const account = Number((await getDb().execute({ sql: `SELECT id FROM ledger_accounts WHERE household_id = ? AND owner_user_id = ? LIMIT 1`, args: [hh, id] })).rows[0].id)
  return { id, hh, token, account }
}

function req(token: string, method: string, url: string, body?: unknown) {
  return new NextRequest(`${ORIGIN}${url}`, {
    method,
    headers: { host: 'localhost:3002', origin: ORIGIN, cookie: `fos_session=${token}`, 'content-type': 'application/json', 'user-agent': 'vitest' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

/** Starts a consent through the API and returns the state sent to the bank. */
async function startConsent(token: string, personal = true) {
  const { POST } = await import('@/app/api/connections/route')
  const res = await POST(req(token, 'POST', '/api/connections', { aspsp: 'Banco Exemplo', personal }), {})
  expect(res.status).toBe(200)
  const { connectionId, url } = (await res.json()) as { connectionId: number; url: string }
  return { connectionId, state: new URL(url).searchParams.get('state') as string }
}

async function callback(token: string, query: string) {
  const { GET } = await import('@/app/api/sync/bank/callback/route')
  const r = new NextRequest(`${ORIGIN}/api/sync/bank/callback?${query}`, { headers: { host: 'localhost:3002', cookie: `fos_session=${token}` } })
  return GET(r, {})
}

const tx = (id: string, date: string, amount: string, ind: 'CRDT' | 'DBIT', text: string, status = 'BOOK') => ({
  entry_reference: id, transaction_amount: { amount, currency: 'EUR' }, credit_debit_indicator: ind, status, booking_date: date, value_date: date, remittance_information: [text],
})

describe('Enable Banking client', () => {
  it('signs an RS256 JWT with the application id as kid and the documented claims', async () => {
    const { loadEbConfig, makeJwt } = await import('@/lib/connectors/enablebanking/client')
    const jwt = makeJwt(loadEbConfig(), 1_700_000_000)
    const [h, b, s] = jwt.split('.')
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ typ: 'JWT', alg: 'RS256', kid: APP_ID })
    expect(JSON.parse(Buffer.from(b, 'base64url').toString())).toEqual({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: 1_700_000_000, exp: 1_700_003_600 })
    expect(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${b}`), publicKey, Buffer.from(s, 'base64url'))).toBe(true)
  })

  it('fails closed with clear messages when misconfigured', async () => {
    const { loadEbConfig } = await import('@/lib/connectors/enablebanking/client')
    const env = { ...process.env }
    expect(() => loadEbConfig({})).toThrow(/ENABLE_BANKING_APPLICATION_ID.*ENABLE_BANKING_PRIVATE_KEY_PATH.*ENABLE_BANKING_REDIRECT_URI/)
    expect(() => loadEbConfig({ ...env, ENABLE_BANKING_REDIRECT_URI: 'https://x.test/other' })).toThrow(/\/api\/sync\/bank\/callback/)
    fs.chmodSync(env.ENABLE_BANKING_PRIVATE_KEY_PATH as string, 0o644)
    if (process.platform !== 'win32') expect(() => loadEbConfig(env)).toThrow(/chmod 600/)
  })
})

describe('normalisation', () => {
  it('signs by debit/credit, skips pending, keeps the IBAN out of names', async () => {
    const n = await import('@/lib/connectors/enablebanking/normalize')
    expect(n.normalizeTransaction('r', tx('1', '2026-11-02', '12.34', 'DBIT', 'CAFE')).movement).toMatchObject({ amountCents: -1234, bookedOn: '2026-11-02', description: 'CAFE' })
    expect(n.normalizeTransaction('r', tx('2', '2026-11-02', '-5.00', 'DBIT', 'X')).movement?.amountCents).toBe(-500)
    expect(n.normalizeTransaction('r', tx('3', '2026-11-02', '1000', 'CRDT', 'SALARIO')).movement?.amountCents).toBe(100000)
    expect(n.normalizeTransaction('r', tx('4', '2026-11-02', '1', 'DBIT', 'P', 'PDNG'))).toEqual({ movement: null, error: null })
    expect(n.normalizeTransaction('r', tx('5', '2026-11-02', 'abc', 'DBIT', 'P')).error).toMatch(/Valor inválido/)
    const a = n.toStoredAccount({ uid: 'u', account_id: { iban: 'PT50 0000 0000 0000 0000 1234 5' }, name: 'Conta', currency: 'eur', cash_account_type: 'SVGS' })
    expect(a).toMatchObject({ name: 'Conta ···2345', currency: 'EUR', kind: 'savings' })
    expect(JSON.stringify(a)).not.toContain('PT50')
  })
})

describe('consent, mapping and sync', () => {
  it('runs the whole flow, never duplicates, and keeps secrets encrypted', async () => {
    const a = await user('a@example.test')
    const { connectionId, state } = await startConsent(a.token)
    const auth = calls.find((c) => c.url.pathname === '/auth')!
    expect(auth.body).toMatchObject({ aspsp: { name: 'Banco Exemplo', country: 'PT' }, redirect_url: `${ORIGIN}/api/sync/bank/callback`, psu_type: 'personal' })
    expect(auth.headers.Authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)

    const cb = await callback(a.token, `code=abc123&state=${state}`)
    expect(cb.status).toBe(303)
    expect(cb.headers.get('location')).toBe(`${ORIGIN}/ligacoes?ok=${connectionId}`)
    // State is single-use.
    expect((await callback(a.token, `code=abc123&state=${state}`)).headers.get('location')).toMatch(/erro=/)

    const { getDb } = await import('@/lib/db')
    const raw = (await getDb().execute(`SELECT group_concat(ciphertext) AS c FROM connection_secrets`)).rows[0].c as string
    expect(raw).not.toContain('sess-1')
    expect(raw).not.toContain('uid-a')

    const { GET: listAcc, POST: mapAcc } = await import('@/app/api/connections/[id]/accounts/route')
    const ctx = { params: { id: String(connectionId) } }
    const accs = (await (await listAcc(req(a.token, 'GET', `/api/connections/${connectionId}/accounts`), ctx)).json()) as Array<{ ref: string; name: string }>
    expect(accs.map((x) => x.name)).toEqual(['Conta à ordem ···0001', 'Poupança ···0002'])
    expect(JSON.stringify(accs)).not.toMatch(/PT50|uid-/)

    // Sync without mapping is refused.
    const { POST: sync } = await import('@/app/api/connections/[id]/sync/route')
    expect((await sync(req(a.token, 'POST', `/api/connections/${connectionId}/sync`), ctx)).status).toBe(409)

    let r = await mapAcc(req(a.token, 'POST', `/api/connections/${connectionId}/accounts`, { ref: accs[0].ref, account_id: a.account }), ctx)
    expect(r.status).toBe(200)
    r = await mapAcc(req(a.token, 'POST', `/api/connections/${connectionId}/accounts`, { ref: accs[1].ref, create: { name: 'Poupança', kind: 'savings' } }), ctx)
    expect(r.status).toBe(200)

    fake.pages['uid-a'] = [
      { transactions: [tx('t1', '2026-11-01', '1500.00', 'CRDT', 'SALARIO'), tx('t2', '2026-11-03', '4.50', 'DBIT', 'CAFE')], continuation_key: '1' },
      { transactions: [tx('t3', '2026-11-03', '4.50', 'DBIT', 'CAFE'), tx('t4', '2026-11-04', '9.99', 'DBIT', 'PENDENTE', 'PDNG')], continuation_key: null },
    ]
    fake.pages['uid-b'] = [{ transactions: [tx('s1', '2026-11-05', '50.00', 'CRDT', 'TRF DE CONTA')] }]
    let res = (await (await sync(req(a.token, 'POST', `/api/connections/${connectionId}/sync`), ctx)).json()) as { status: string; inserted: number; duplicate: number }
    expect(res).toMatchObject({ status: 'ok', inserted: 4, duplicate: 0 })
    const txCall = calls.find((c) => c.url.pathname === '/accounts/uid-a/transactions')!
    expect(txCall.url.searchParams.get('date_from')).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(txCall.headers['Psu-User-Agent']).toBe('vitest')

    // Same data again: nothing new; the next request overlaps the last date by 10 days.
    calls = []
    res = (await (await sync(req(a.token, 'POST', `/api/connections/${connectionId}/sync`), ctx)).json()) as typeof res
    expect(res).toMatchObject({ inserted: 0, duplicate: 4 })
    expect(calls.find((c) => c.url.pathname === '/accounts/uid-a/transactions')!.url.searchParams.get('date_from')).toBe('2026-10-24')

    const sums = await getDb().execute({ sql: `SELECT count(*) AS n, sum(amount_cents) AS s FROM ledger_movements WHERE account_id = ?`, args: [a.account] })
    expect(Number(sums.rows[0].n)).toBe(3)
    expect(Number(sums.rows[0].s)).toBe(150000 - 450 - 450)
  })

  it('starts after the last movement already in the account (e.g. from statements)', async () => {
    const a = await user('a@example.test')
    const { getDb } = await import('@/lib/db')
    await getDb().execute({ sql: `INSERT INTO ledger_movements (household_id, account_id, booked_on, description, amount_cents, kind, source) VALUES (?, ?, '2026-10-31', 'DO EXTRATO', -100, 'expense', 'import')`, args: [a.hh, a.account] })
    const { connectionId, state } = await startConsent(a.token)
    await callback(a.token, `code=abc&state=${state}`)
    const { listConsentAccounts } = await import('@/lib/connectors/enablebanking/flow')
    const { mapConsentAccount } = await import('@/lib/connectors/sync')
    const accs = await listConsentAccounts(a.hh, connectionId)
    const m = await mapConsentAccount(a.hh, a.id, connectionId, { ref: accs[0].ref, accountId: a.account }, accs.map((x) => x.ref))
    expect(m.syncFrom).toBe('2026-11-01')
  })

  it('is household-scoped and personal connections belong to their owner', async () => {
    const a = await user('a@example.test')
    const b = await user('b@example.test') // same household
    const c = await user('c@example.test', { newHousehold: true })
    const { connectionId, state } = await startConsent(a.token, true)
    // Another household cannot complete the consent even with the state.
    expect((await callback(c.token, `code=x&state=${state}`)).headers.get('location')).toMatch(/erro=/)
    // Same household, not the owner: refused.
    expect((await callback(b.token, `code=x&state=${state}`)).headers.get('location')).toMatch(/erro=/)
    expect((await callback(a.token, `code=x&state=${state}`)).headers.get('location')).toMatch(/ok=/)
    const { DELETE } = await import('@/app/api/connections/[id]/route')
    expect((await DELETE(req(b.token, 'DELETE', `/api/connections/${connectionId}`), { params: { id: String(connectionId) } })).status).toBe(403)
    expect((await DELETE(req(c.token, 'DELETE', `/api/connections/${connectionId}`), { params: { id: String(connectionId) } })).status).toBe(404)
    const { GET } = await import('@/app/api/connections/route')
    const seenByC = (await (await GET(req(c.token, 'GET', '/api/connections'), {})).json()) as { connections: unknown[] }
    expect(seenByC.connections).toEqual([])
  })

  it('revoking deletes secrets and closes the bank session', async () => {
    const a = await user('a@example.test')
    const { connectionId, state } = await startConsent(a.token)
    await callback(a.token, `code=x&state=${state}`)
    const { DELETE } = await import('@/app/api/connections/[id]/route')
    expect((await DELETE(req(a.token, 'DELETE', `/api/connections/${connectionId}`), { params: { id: String(connectionId) } })).status).toBe(200)
    expect(calls.some((c) => c.method === 'DELETE' && c.url.pathname === '/sessions/sess-1')).toBe(true)
    const { getDb } = await import('@/lib/db')
    expect(Number((await getDb().execute(`SELECT count(*) AS n FROM connection_secrets`)).rows[0].n)).toBe(0)
  })

  it('a refused bank call is logged and marks the consent expired', async () => {
    const a = await user('a@example.test')
    const { connectionId, state } = await startConsent(a.token)
    await callback(a.token, `code=x&state=${state}`)
    const { listConsentAccounts } = await import('@/lib/connectors/enablebanking/flow')
    const { mapConsentAccount, syncConnection } = await import('@/lib/connectors/sync')
    const accs = await listConsentAccounts(a.hh, connectionId)
    await mapConsentAccount(a.hh, a.id, connectionId, { ref: accs[0].ref, accountId: a.account }, accs.map((x) => x.ref))
    fake.failTransactions = 401
    const r = await syncConnection(a.hh, a.id, connectionId)
    expect(r.status).toBe('error')
    const { listConnections } = await import('@/lib/connectors/store')
    const [c] = await listConnections(a.hh, a.id)
    expect(c.status).toBe('expired')
    expect(c.lastError).toMatch(/401/)
    const { getDb } = await import('@/lib/db')
    expect((await getDb().execute(`SELECT status FROM sync_runs`)).rows.map((x) => x.status)).toEqual(['error'])
  })

  it('lists only banks for personal accounts and rejects unknown ones', async () => {
    const a = await user('a@example.test')
    const { GET } = await import('@/app/api/connections/aspsps/route')
    const list = (await (await GET(req(a.token, 'GET', '/api/connections/aspsps?country=PT'), {})).json()) as Array<{ name: string; maxConsentDays: number }>
    expect(list).toEqual([{ name: 'Banco Exemplo', country: 'PT', maxConsentDays: 180 }])
    const { POST } = await import('@/app/api/connections/route')
    expect((await POST(req(a.token, 'POST', '/api/connections', { aspsp: 'Só Empresas' }), {})).status).toBe(400)
  })
})
