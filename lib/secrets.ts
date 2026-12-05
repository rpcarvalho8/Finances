/**
 * Secret vault (D0): connector secrets are stored encrypted with AES-256-GCM.
 *
 * - The master key never lives in the database or in git. It comes from
 *   FINANCE_OS_MASTER_KEY (64 hex chars) or FINANCE_OS_MASTER_KEY_FILE (a file
 *   with the 64 hex chars, readable only by its owner: mode 600 on Unix).
 * - Without a master key every secret operation fails closed: connectors stay off.
 * - Each ciphertext is bound to where it is stored (AAD = connection id + name),
 *   so a row copied onto another connection does not decrypt.
 * - A backup of the database without the master key exposes no secrets.
 * - Plaintext values are never logged or put in error messages.
 */
import crypto from 'crypto'
import fs from 'fs'

export const MASTER_KEY_ENV = 'FINANCE_OS_MASTER_KEY'
export const MASTER_KEY_FILE_ENV = 'FINANCE_OS_MASTER_KEY_FILE'
const FORMAT = 'v1'
const HEX_KEY = /^[0-9a-f]{64}$/i

export class SecretsError extends Error {
  constructor(message: string, readonly code: 'NO_MASTER_KEY' | 'BAD_MASTER_KEY' | 'WRONG_KEY' | 'CORRUPT') {
    super(message)
    this.name = 'SecretsError'
  }
}

export type MasterKey = { key: Buffer; id: string }

function parseKey(raw: string, from: string): MasterKey {
  const hex = raw.trim()
  if (!HEX_KEY.test(hex)) throw new SecretsError(`Chave-mestra inválida em ${from}: tem de ter 64 caracteres hexadecimais (openssl rand -hex 32).`, 'BAD_MASTER_KEY')
  const key = Buffer.from(hex, 'hex')
  return { key, id: keyId(key) }
}

/** Short public fingerprint of a key (safe to store; reveals nothing about the key). */
export function keyId(key: Buffer): string {
  return crypto.createHmac('sha256', key).update('finance-os/master-key-id').digest('hex').slice(0, 16)
}

/** Reads the master key from the environment. Throws SecretsError when absent or unsafe. */
export function loadMasterKey(env: Record<string, string | undefined> = process.env): MasterKey {
  const inline = env[MASTER_KEY_ENV]
  if (inline) return parseKey(inline, MASTER_KEY_ENV)
  const file = env[MASTER_KEY_FILE_ENV]
  if (file) {
    let st: fs.Stats
    try {
      st = fs.statSync(file)
    } catch {
      throw new SecretsError(`O ficheiro da chave-mestra não existe ou não é legível (${MASTER_KEY_FILE_ENV}).`, 'NO_MASTER_KEY')
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new SecretsError(`O ficheiro da chave-mestra pode ser lido por outros utilizadores. Corre: chmod 600 <ficheiro>`, 'BAD_MASTER_KEY')
    }
    return parseKey(fs.readFileSync(file, 'utf8'), MASTER_KEY_FILE_ENV)
  }
  throw new SecretsError(`Falta a chave-mestra: define ${MASTER_KEY_FILE_ENV} (recomendado) ou ${MASTER_KEY_ENV}. Ver docs/CONECTORES.md.`, 'NO_MASTER_KEY')
}

/** True when a usable master key is configured (for the UI to explain why connectors are off). */
export function hasMasterKey(env: Record<string, string | undefined> = process.env): boolean {
  try {
    loadMasterKey(env)
    return true
  } catch {
    return false
  }
}

const b64 = (b: Buffer) => b.toString('base64url')

/** Encrypts `plaintext`, bound to `aad`. Output: `v1:<keyId>:<iv>:<ciphertext>:<tag>` (base64url). */
export function encryptSecret(plaintext: string, aad: string, mk: MasterKey = loadMasterKey()): string {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', mk.key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return [FORMAT, mk.id, b64(iv), b64(ct), b64(cipher.getAuthTag())].join(':')
}

export function decryptSecret(payload: string, aad: string, mk: MasterKey = loadMasterKey()): string {
  const parts = payload.split(':')
  if (parts.length !== 5 || parts[0] !== FORMAT) throw new SecretsError('Segredo guardado num formato desconhecido.', 'CORRUPT')
  const [, id, ivB, ctB, tagB] = parts
  if (id !== mk.id) throw new SecretsError('Este segredo foi cifrado com outra chave-mestra. Volta a ligar a conta.', 'WRONG_KEY')
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', mk.key, Buffer.from(ivB, 'base64url'))
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(Buffer.from(tagB, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(ctB, 'base64url')), decipher.final()]).toString('utf8')
  } catch {
    throw new SecretsError('Não foi possível decifrar o segredo (dados alterados ou noutro sítio).', 'CORRUPT')
  }
}

/** Key id embedded in a stored payload (without decrypting). */
export function payloadKeyId(payload: string): string | null {
  const parts = payload.split(':')
  return parts.length === 5 && parts[0] === FORMAT ? parts[1] : null
}
