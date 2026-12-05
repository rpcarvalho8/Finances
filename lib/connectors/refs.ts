import crypto from 'crypto'

/** Stable, non-reversible id for an external account / transaction id. */
export function hashExternalRef(connector: string, externalId: string): string {
  return crypto.createHash('sha256').update(`${connector}:${externalId.replace(/\s/g, '')}`).digest('hex').slice(0, 32)
}
