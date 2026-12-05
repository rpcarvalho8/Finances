import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

// Synthetic users and a fake connector only. No real keys: test master keys are random per run.
const PW = 'synthetic-password-123'
const HEX = (n: number) => n.toString(16).padStart(2, '0').repeat(32)

let tmpDir: string

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-os-conn-'))
  process.env.DATABASE_URL = `file:${path.join(tmpDir, 'finance.db')}`
  process.env.FINANCE_OS_MASTER_KEY = HEX(1)
  const { migrate } = await import('@/lib/migrate')
  await migrate({ backup: false })
  const { CONNECTORS } = await import('@/lib/connectors/registry')
  if (!CONNECTORS.some((c) => c.id === 'fake')) {
    CONNECTORS.push({
      id: 'fake', label: 'Fake', kind: 'bank', auth: 'api_key', capabilities: ['movements'], secretNames: ['token'],
      fetch: async () => ({ accounts: [], movements: [], positions: [], warnings: [] }),
    })
  }
})

afterEach(async () => {
  const { closeDb } = await import('@/lib/db')
  const { resetForeignKeysFlag } = await import('@/lib/auth/session')
  closeDb()
  resetForeignKeysFlag()
  delete process.env.DATABASE_URL
  delete process.env.FINANCE_OS_MASTER_KEY
  delete process.env.FINANCE_OS_MASTER_KEY_FILE
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

async function user(email: string, opts: { newHousehold?: boolean } = {}) {
  const { addUser } = await import('@/lib/auth/users')
  const { getDb } = await import('@/lib/db')
  const id = await addUser(email.split('@')[0].toUpperCase() + ' Exemplo', email, PW, opts)
  const hh = Number((await getDb().execute({ sql: `SELECT household_id FROM household_members WHERE user_id = ?`, args: [id] })).rows[0].household_id)
  return { id, hh }
}

describe('secret vault', () => {
  it('round-trips, never stores plaintext, binds to the AAD', async () => {
    const s = await import('@/lib/secrets')
    const mk = s.loadMasterKey()
    const ct = s.encryptSecret('token-abc', 'aad-1', mk)
    expect(ct.startsWith('v1:')).toBe(true)
    expect(ct).not.toContain('token-abc')
    expect(s.encryptSecret('token-abc', 'aad-1', mk)).not.toBe(ct) // random IV
    expect(s.decryptSecret(ct, 'aad-1', mk)).toBe('token-abc')
    expect(() => s.decryptSecret(ct, 'aad-2', mk)).toThrow(/decifrar/)
    const parts = ct.split(':')
    parts[3] = Buffer.from('tampered').toString('base64url')
    expect(() => s.decryptSecret(parts.join(':'), 'aad-1', mk)).toThrow(/decifrar/)
  })

  it('refuses a different master key with a clear error', async () => {
    const s = await import('@/lib/secrets')
    const ct = s.encryptSecret('x', 'a', s.loadMasterKey({ FINANCE_OS_MASTER_KEY: HEX(1) }))
    expect(() => s.decryptSecret(ct, 'a', s.loadMasterKey({ FINANCE_OS_MASTER_KEY: HEX(2) }))).toThrow(/outra chave-mestra/)
  })

  it('fails closed without a key, rejects malformed keys and world-readable key files', async () => {
    const s = await import('@/lib/secrets')
    expect(() => s.loadMasterKey({})).toThrow(/Falta a chave-mestra/)
    expect(s.hasMasterKey({})).toBe(false)
    expect(() => s.loadMasterKey({ FINANCE_OS_MASTER_KEY: 'abc' })).toThrow(/64 caracteres/)
    const f = path.join(tmpDir, 'master.key')
    fs.writeFileSync(f, HEX(3) + '\n', { mode: 0o644 })
    fs.chmodSync(f, 0o644)
    if (process.platform !== 'win32') expect(() => s.loadMasterKey({ FINANCE_OS_MASTER_KEY_FILE: f })).toThrow(/chmod 600/)
    fs.chmodSync(f, 0o600)
    expect(s.loadMasterKey({ FINANCE_OS_MASTER_KEY_FILE: f }).id).toBe(s.loadMasterKey({ FINANCE_OS_MASTER_KEY: HEX(3) }).id)
  })
})

describe('connections store', () => {
  it('stores secrets encrypted and never lists their values', async () => {
    const st = await import('@/lib/connectors/store')
    const { getDb } = await import('@/lib/db')
    const a = await user('a@example.test')
    const id = await st.createConnection(a.hh, a.id, { connector: 'fake', label: 'Banco A', personal: true })
    await st.setSecret(a.hh, a.id, id, 'token', 'secret-value-123')
    const raw = await getDb().execute(`SELECT ciphertext FROM connection_secrets`)
    expect(String(raw.rows[0].ciphertext)).not.toContain('secret-value-123')
    const list = await st.listConnections(a.hh, a.id)
    expect(list).toHaveLength(1)
    expect(list[0].secretNames).toEqual(['token'])
    expect(JSON.stringify(list)).not.toContain('secret-value-123')
    expect(await st.getSecrets(a.hh, id)).toEqual({ token: 'secret-value-123' })
  })

  it('rejects unknown connectors and bad secret names', async () => {
    const st = await import('@/lib/connectors/store')
    const a = await user('a@example.test')
    await expect(st.createConnection(a.hh, a.id, { connector: 'nope', label: 'X', personal: true })).rejects.toThrow(/desconhecido/)
    const id = await st.createConnection(a.hh, a.id, { connector: 'fake', label: 'X', personal: true })
    await expect(st.setSecret(a.hh, a.id, id, '../x', 'v')).rejects.toThrow(/inválido/)
  })

  it('is household-scoped: another household gets 404', async () => {
    const st = await import('@/lib/connectors/store')
    const a = await user('a@example.test')
    const b = await user('b@example.test', { newHousehold: true })
    expect(b.hh).not.toBe(a.hh)
    const id = await st.createConnection(a.hh, a.id, { connector: 'fake', label: 'X', personal: false })
    await st.setSecret(a.hh, a.id, id, 'token', 'v')
    await expect(st.getSecrets(b.hh, id)).rejects.toMatchObject({ status: 404 })
    await expect(st.setSecret(b.hh, b.id, id, 'token', 'w')).rejects.toMatchObject({ status: 404 })
    await expect(st.revokeConnection(b.hh, b.id, id)).rejects.toMatchObject({ status: 404 })
    expect(await st.listConnections(b.hh, b.id)).toEqual([])
  })

  it('personal connections are managed only by their owner; joint by any member', async () => {
    const st = await import('@/lib/connectors/store')
    const a = await user('a@example.test')
    const b = await user('b@example.test') // same household
    expect(b.hh).toBe(a.hh)
    const personal = await st.createConnection(a.hh, a.id, { connector: 'fake', label: 'Pessoal', personal: true })
    const joint = await st.createConnection(a.hh, a.id, { connector: 'fake', label: 'Conjunta', personal: false })
    await expect(st.setSecret(b.hh, b.id, personal, 'token', 'v')).rejects.toMatchObject({ status: 403 })
    await expect(st.revokeConnection(b.hh, b.id, personal)).rejects.toMatchObject({ status: 403 })
    await st.setSecret(b.hh, b.id, joint, 'token', 'v')
    const seenByB = await st.listConnections(b.hh, b.id)
    expect(seenByB.map((c) => [c.label, c.canManage])).toEqual([['Pessoal', false], ['Conjunta', true]])
  })

  it('revoking deletes secrets at once and blocks further use', async () => {
    const st = await import('@/lib/connectors/store')
    const { getDb } = await import('@/lib/db')
    const a = await user('a@example.test')
    const id = await st.createConnection(a.hh, a.id, { connector: 'fake', label: 'X', personal: true })
    await st.setSecret(a.hh, a.id, id, 'token', 'v')
    await st.revokeConnection(a.hh, a.id, id)
    expect((await getDb().execute(`SELECT count(*) AS n FROM connection_secrets`)).rows[0].n).toBe(0)
    await expect(st.getSecrets(a.hh, id)).rejects.toMatchObject({ status: 409 })
    await expect(st.setSecret(a.hh, a.id, id, 'token', 'v')).rejects.toMatchObject({ status: 409 })
    await expect(st.setConnectionStatus(a.hh, id, { status: 'active' })).rejects.toMatchObject({ status: 409 })
  })

  it('warns before consent expiry and expires connections past it', async () => {
    const st = await import('@/lib/connectors/store')
    const a = await user('a@example.test')
    const id = await st.createConnection(a.hh, a.id, { connector: 'fake', label: 'X', personal: true })
    const now = new Date('2027-01-01T00:00:00Z')
    await st.setConnectionStatus(a.hh, id, { status: 'active', consentExpiresAt: '2027-01-10T00:00:00Z' })
    expect((await st.listConnections(a.hh, a.id, now))[0].expiresSoon).toBe(true)
    expect(await st.expireConnections(now)).toBe(0)
    expect(await st.expireConnections(new Date('2027-01-11T00:00:00Z'))).toBe(1)
    expect((await st.listConnections(a.hh, a.id))[0].status).toBe('expired')
  })

  it('logs sync runs and updates last sync only on success', async () => {
    const st = await import('@/lib/connectors/store')
    const a = await user('a@example.test')
    const id = await st.createConnection(a.hh, a.id, { connector: 'fake', label: 'X', personal: true })
    await expect(st.startSyncRun(a.hh, a.id, id, null)).rejects.toMatchObject({ status: 409 }) // pending
    await st.setConnectionStatus(a.hh, id, { status: 'active' })
    const r1 = await st.startSyncRun(a.hh, a.id, id, '2026-01-01')
    await st.finishSyncRun(a.hh, r1, { status: 'error', report: { error: 'timeout' } })
    expect((await st.listConnections(a.hh, a.id))[0].lastSyncAt).toBeNull()
    const r2 = await st.startSyncRun(a.hh, a.id, id, '2026-01-01')
    await st.finishSyncRun(a.hh, r2, { status: 'ok', total: 3, inserted: 2, duplicate: 1 })
    expect((await st.listConnections(a.hh, a.id))[0].lastSyncAt).not.toBeNull()
    await expect(st.finishSyncRun(a.hh, r2, { status: 'ok' })).rejects.toMatchObject({ status: 404 })
  })

  it('a connection account must belong to the same household (DB trigger)', async () => {
    const st = await import('@/lib/connectors/store')
    const { getDb } = await import('@/lib/db')
    const a = await user('a@example.test')
    const b = await user('b@example.test', { newHousehold: true })
    const id = await st.createConnection(a.hh, a.id, { connector: 'fake', label: 'X', personal: false })
    const otherAccount = Number((await getDb().execute({ sql: `SELECT id FROM ledger_accounts WHERE household_id = ? LIMIT 1`, args: [b.hh] })).rows[0].id)
    await expect(
      getDb().execute({ sql: `INSERT INTO connection_accounts (connection_id, external_ref_hash, account_id) VALUES (?, ?, ?)`, args: [id, st.hashExternalRef('fake', 'acc-1'), otherAccount] }),
    ).rejects.toThrow(/household mismatch/)
  })
})
