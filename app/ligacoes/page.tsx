'use client'
import { useCallback, useEffect, useState } from 'react'
import { Card, PageHeader, SectionTitle } from '@/components/UI'

type Connection = {
  id: number
  connector: string
  label: string
  institution: string | null
  ownerUserId: number | null
  status: 'pending' | 'active' | 'expired' | 'revoked' | 'error'
  consentExpiresAt: string | null
  expiresSoon: boolean
  lastSyncAt: string | null
  lastError: string | null
  canManage: boolean
}
type Setup = { masterKey: boolean; enableBanking: string | null }
type Aspsp = { name: string; country: string; maxConsentDays: number }
type ConsentAccount = { ref: string; name: string; currency: string; kind: string; accountId: number | null; syncFrom: string | null }
type Account = { id: number; name: string; owner: string; ownerKey: string; kind: string }

const inp: React.CSSProperties = { background: 'var(--s2)', border: '1px solid var(--bd)', borderRadius: 'var(--rs)', color: 'var(--t)', fontFamily: 'var(--fb)', fontSize: '13px', padding: '8px 11px', outline: 'none', width: '100%' }
const btn = (primary: boolean): React.CSSProperties => ({ background: primary ? 'var(--accent)' : 'var(--s2)', color: primary ? '#0c0c0f' : 'var(--t)', border: primary ? 'none' : '1px solid var(--bd)', borderRadius: 'var(--rs)', fontSize: '13px', fontWeight: 600, padding: '8px 16px', cursor: 'pointer' })
const STATUS: Record<Connection['status'], [string, string]> = {
  pending: ['À espera do banco', 'var(--m)'],
  active: ['Ativa', '#6ef9a8'],
  expired: ['Consentimento expirado', '#f9c67e'],
  revoked: ['Revogada', 'var(--m)'],
  error: ['Erro', '#f97e7e'],
}
const date = (s: string | null) => (s ? new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z').toLocaleDateString('pt-PT') : '—')

async function json<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as { error?: string }).error ?? 'Erro')
  return data as T
}

function ConsentAccounts({ conn, accounts, onChange, setMessage }: { conn: Connection; accounts: Account[]; onChange: () => void; setMessage: (m: { ok: boolean; text: string }) => void }) {
  const [list, setList] = useState<ConsentAccount[]>([])
  const load = useCallback(() => {
    fetch(`/api/connections/${conn.id}/accounts`).then((r) => json<ConsentAccount[]>(r)).then(setList).catch(() => setList([]))
  }, [conn.id])
  useEffect(load, [load])

  async function map(a: ConsentAccount, value: string) {
    try {
      if (value === '') {
        await json(await fetch(`/api/connections/${conn.id}/accounts?ref=${a.ref}`, { method: 'DELETE' }))
      } else {
        const body = value === 'new'
          ? { ref: a.ref, create: { name: a.name, kind: a.kind, owner: conn.ownerUserId === null ? 'conjunta' : undefined, institution: conn.institution ?? undefined } }
          : { ref: a.ref, account_id: Number(value) }
        const r = await json<{ syncFrom: string | null }>(await fetch(`/api/connections/${conn.id}/accounts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))
        if (r.syncFrom) setMessage({ ok: true, text: `Associada. Como a conta já tem movimentos, a sincronização começa em ${date(r.syncFrom)}.` })
      }
      load()
      onChange()
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message })
    }
  }

  if (!list.length) return null
  return (
    <div style={{ marginTop: '12px', display: 'grid', gap: '8px' }}>
      {list.map((a) => (
        <div key={a.ref} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', alignItems: 'center', fontSize: '13px' }}>
          <span>{a.name} <span style={{ color: 'var(--m)' }}>· {a.currency}</span></span>
          <select disabled={!conn.canManage} value={a.accountId ?? ''} onChange={(e) => map(a, e.target.value)} style={inp}>
            <option value="">Não sincronizar</option>
            {accounts.map((x) => <option key={x.id} value={x.id}>{x.name} · {x.owner}</option>)}
            <option value="new">+ Criar conta nova «{a.name}»</option>
          </select>
        </div>
      ))}
    </div>
  )
}

export default function ConnectionsPage() {
  const [conns, setConns] = useState<Connection[]>([])
  const [setup, setSetup] = useState<Setup | null>(null)
  const [aspsps, setAspsps] = useState<Aspsp[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [form, setForm] = useState({ aspsp: '', label: '', personal: true })
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(async () => {
    const d = await fetch('/api/connections').then((r) => json<{ connections: Connection[]; setup: Setup }>(r))
    setConns(d.connections.filter((c) => c.status !== 'revoked'))
    setSetup(d.setup)
    fetch('/api/accounts').then((r) => json<Account[]>(r)).then(setAccounts).catch(() => {})
    if (d.setup.masterKey && !d.setup.enableBanking) {
      fetch('/api/connections/aspsps?country=PT').then((r) => json<Aspsp[]>(r)).then((a) => { setAspsps(a); setForm((f) => (f.aspsp ? f : { ...f, aspsp: a[0]?.name ?? '' })) }).catch((e) => setMessage({ ok: false, text: e.message }))
    }
  }, [])

  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    if (q.get('ok')) setMessage({ ok: true, text: 'Banco ligado. Escolhe agora para que conta vai cada conta do banco e carrega em Sincronizar.' })
    if (q.get('erro')) setMessage({ ok: false, text: q.get('erro') as string })
    if (q.get('ok') || q.get('erro')) window.history.replaceState(null, '', '/ligacoes')
    load().catch((e) => setMessage({ ok: false, text: e.message }))
  }, [load])

  async function connect() {
    setBusy('connect')
    setMessage(null)
    try {
      const r = await json<{ url: string }>(await fetch('/api/connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ aspsp: form.aspsp, country: 'PT', label: form.label || undefined, personal: form.personal }) }))
      window.location.href = r.url
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message })
      setBusy(null)
      load()
    }
  }

  async function sync(c: Connection) {
    setBusy(`sync-${c.id}`)
    setMessage(null)
    try {
      const r = await json<{ status: string; inserted: number; duplicate: number; warnings: string[] }>(await fetch(`/api/connections/${c.id}/sync`, { method: 'POST' }))
      setMessage({ ok: r.status !== 'error', text: r.status === 'error' ? r.warnings[0] ?? 'Erro' : `${c.label}: ${r.inserted} movimentos novos, ${r.duplicate} já existiam.${r.warnings.length ? ' ' + r.warnings.join(' ') : ''}` })
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message })
    } finally {
      setBusy(null)
      load()
    }
  }

  async function revoke(c: Connection) {
    setBusy(`revoke-${c.id}`)
    try {
      await json(await fetch(`/api/connections/${c.id}`, { method: 'DELETE' }))
      setMessage({ ok: true, text: `${c.label}: ligação revogada. Os movimentos já importados ficam.` })
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message })
    } finally {
      setBusy(null)
      load()
    }
  }

  const ready = setup?.masterKey && !setup.enableBanking

  return (
    <div className="fade-up">
      <PageHeader title="Liga" italic="ções" sub="Bancos ligados por PSD2 (só leitura) através do Enable Banking" />
      {message && <Card style={{ marginBottom: '16px', borderColor: message.ok ? '#6ef9a8' : '#f97e7e', fontSize: '13px' }}>{message.text}</Card>}
      {setup && !ready && (
        <Card style={{ marginBottom: '16px', fontSize: '13px', lineHeight: 1.6 }}>
          <SectionTitle>Falta configurar no servidor</SectionTitle>
          {!setup.masterKey && <div>• Chave-mestra do cofre: corre <code>npm run secrets:init</code> e põe o caminho em <code>FINANCE_OS_MASTER_KEY_FILE</code> no <code>.env.local</code>.</div>}
          {setup.enableBanking && <div>• {setup.enableBanking}</div>}
          <div style={{ color: 'var(--m)', marginTop: '6px' }}>Depois reinicia a app.</div>
        </Card>
      )}
      {ready && (
        <Card style={{ marginBottom: '16px' }}>
          <SectionTitle>Ligar um banco</SectionTitle>
          <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr 1fr auto', gap: '12px', alignItems: 'end' }}>
            <label style={{ fontSize: '12px', color: 'var(--m)' }}>Banco
              <select value={form.aspsp} onChange={(e) => setForm({ ...form, aspsp: e.target.value })} style={inp}>
                {aspsps.map((a) => <option key={a.name} value={a.name}>{a.name}</option>)}
              </select>
            </label>
            <label style={{ fontSize: '12px', color: 'var(--m)' }}>Nome (opcional)
              <input value={form.label} placeholder={form.aspsp} onChange={(e) => setForm({ ...form, label: e.target.value })} style={inp} />
            </label>
            <label style={{ fontSize: '12px', color: 'var(--m)' }}>De quem
              <select value={form.personal ? 'me' : 'joint'} onChange={(e) => setForm({ ...form, personal: e.target.value === 'me' })} style={inp}>
                <option value="me">Minha (só eu gero)</option>
                <option value="joint">Conjunta</option>
              </select>
            </label>
            <button disabled={!form.aspsp || busy !== null} onClick={connect} style={btn(true)}>{busy === 'connect' ? 'A abrir o banco…' : 'Ligar'}</button>
          </div>
          <div style={{ fontSize: '12px', color: 'var(--m)', marginTop: '10px' }}>Vais ser levado ao teu banco para autorizar acesso de leitura (saldos e movimentos). A app nunca pode fazer pagamentos.</div>
        </Card>
      )}
      <Card>
        <SectionTitle>Ligações</SectionTitle>
        {!conns.length && <div style={{ fontSize: '13px', color: 'var(--m)' }}>Ainda não há bancos ligados.</div>}
        <div style={{ display: 'grid', gap: '16px' }}>
          {conns.map((c) => {
            const [statusText, statusColor] = STATUS[c.status]
            return (
              <div key={c.id} style={{ borderTop: '1px solid var(--bd)', paddingTop: '14px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{c.label} <span style={{ fontSize: '12px', color: statusColor, fontWeight: 400 }}>· {statusText}</span></div>
                    <div style={{ fontSize: '12px', color: c.expiresSoon ? '#f9c67e' : 'var(--m)' }}>
                      {c.ownerUserId === null ? 'Conjunta' : 'Pessoal'} · consentimento até {date(c.consentExpiresAt)}{c.expiresSoon ? ' (expira em breve: volta a ligar)' : ''} · última sincronização {date(c.lastSyncAt)}
                    </div>
                    {c.lastError && <div style={{ fontSize: '12px', color: '#f97e7e' }}>{c.lastError}</div>}
                  </div>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    {c.status === 'active' && <button disabled={busy !== null} onClick={() => sync(c)} style={btn(true)}>{busy === `sync-${c.id}` ? 'A sincronizar…' : 'Sincronizar'}</button>}
                    {c.canManage && <button disabled={busy !== null} onClick={() => revoke(c)} style={btn(false)}>Revogar</button>}
                  </div>
                </div>
                {c.status === 'active' && <ConsentAccounts conn={c} accounts={accounts} onChange={load} setMessage={setMessage} />}
              </div>
            )
          })}
        </div>
      </Card>
    </div>
  )
}
