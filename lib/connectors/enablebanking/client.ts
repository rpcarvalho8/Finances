/**
 * Minimal Enable Banking API client (https://enablebanking.com/docs/api).
 * Server only. Every request is signed with a short-lived RS256 JWT made with the
 * application's private key, which stays in a file outside the repository.
 *
 * Configuration (.env.local, never in git):
 *   ENABLE_BANKING_APPLICATION_ID   application id from the control panel (JWT kid)
 *   ENABLE_BANKING_PRIVATE_KEY_PATH absolute path to the .pem (mode 600 on Unix)
 *   ENABLE_BANKING_REDIRECT_URI     exactly as registered, ending in /api/sync/bank/callback
 */
import crypto from 'crypto'
import fs from 'fs'
import { LedgerError } from '../../ledger'

export const API_BASE = 'https://api.enablebanking.com'
const JWT_TTL_SECONDS = 3600 // API maximum is 24 h

export type EbConfig = { applicationId: string; privateKey: crypto.KeyObject; redirectUri: string }

/** Route that receives the bank's redirect (kept from the old prototype, already registered). */
export const CALLBACK_PATH = '/api/sync/bank/callback'
const APP_ID = /^[0-9a-f-]{8,64}$/i

/** Reads the configuration. Throws a LedgerError (503) explaining what is missing. */
export function loadEbConfig(env: Record<string, string | undefined> = process.env): EbConfig {
  const applicationId = (env.ENABLE_BANKING_APPLICATION_ID || env.ENABLE_BANKING_APPLICATION_KEY || '').trim()
  const keyPath = (env.ENABLE_BANKING_PRIVATE_KEY_PATH || '').trim()
  const redirectUri = (env.ENABLE_BANKING_REDIRECT_URI || '').trim()
  const missing = [
    !applicationId && 'ENABLE_BANKING_APPLICATION_ID',
    !keyPath && 'ENABLE_BANKING_PRIVATE_KEY_PATH',
    !redirectUri && 'ENABLE_BANKING_REDIRECT_URI',
  ].filter(Boolean)
  if (missing.length) throw new LedgerError(`Enable Banking não configurado: falta ${missing.join(', ')} no .env.local.`, 503)
  if (!APP_ID.test(applicationId)) throw new LedgerError('ENABLE_BANKING_APPLICATION_ID inválido.', 503)
  let redirect: URL
  try {
    redirect = new URL(redirectUri)
  } catch {
    throw new LedgerError('ENABLE_BANKING_REDIRECT_URI não é um URL válido.', 503)
  }
  if (!redirect.pathname.endsWith(CALLBACK_PATH)) {
    throw new LedgerError(`ENABLE_BANKING_REDIRECT_URI tem de terminar em ${CALLBACK_PATH}.`, 503)
  }
  let st: fs.Stats
  try {
    st = fs.statSync(keyPath)
  } catch {
    throw new LedgerError('A chave privada do Enable Banking não existe no caminho indicado.', 503)
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new LedgerError('A chave privada do Enable Banking pode ser lida por outros utilizadores. Corre: chmod 600 <ficheiro>', 503)
  }
  let privateKey: crypto.KeyObject
  try {
    privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath))
  } catch {
    throw new LedgerError('Não foi possível ler a chave privada do Enable Banking (esperado PEM).', 503)
  }
  if (privateKey.asymmetricKeyType !== 'rsa') throw new LedgerError('A chave do Enable Banking tem de ser RSA.', 503)
  return { applicationId, privateKey, redirectUri: redirect.toString() }
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url')

export function makeJwt(cfg: Pick<EbConfig, 'applicationId' | 'privateKey'>, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: cfg.applicationId }))
  const body = b64url(JSON.stringify({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: nowSeconds, exp: nowSeconds + JWT_TTL_SECONDS }))
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${body}`), cfg.privateKey)
  return `${header}.${body}.${b64url(sig)}`
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>

export class EbApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'EbApiError'
  }
}

export type Psu = { ipAddress?: string | null; userAgent?: string | null } | null | undefined

export class EbClient {
  constructor(
    private readonly cfg: EbConfig,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
  ) {}

  get redirectUri(): string {
    return this.cfg.redirectUri
  }

  async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, opts: { body?: unknown; query?: Record<string, string | undefined>; psu?: Psu } = {}): Promise<T> {
    const url = new URL(path, API_BASE)
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, v)
    const headers: Record<string, string> = { Authorization: `Bearer ${makeJwt(this.cfg)}`, Accept: 'application/json' }
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
    if (opts.psu?.ipAddress) headers['Psu-Ip-Address'] = opts.psu.ipAddress
    if (opts.psu?.userAgent) headers['Psu-User-Agent'] = opts.psu.userAgent.slice(0, 300)
    const res = await this.fetchImpl(url.toString(), { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
    if (!res.ok) {
      // The error body may echo request data; keep only a short, generic part.
      let detail = ''
      try {
        const j = (await res.json()) as { message?: unknown; error?: unknown }
        detail = typeof j?.message === 'string' ? j.message : typeof j?.error === 'string' ? j.error : ''
      } catch {
        /* ignore */
      }
      throw new EbApiError(res.status, `Enable Banking respondeu ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
    }
    return (await res.json()) as T
  }
}
