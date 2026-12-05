/**
 * Enable Banking connector (D1): PSD2 account information, read only.
 * ActivoBank, ABANCA and Revolut today; any bank in Enable Banking's list works the same way.
 *
 * Secrets of a connection (encrypted in the vault):
 *   session_id  Enable Banking session created after the bank consent
 *   accounts    JSON StoredAccount[] (uid + display name; no IBAN)
 */
import { parseAmountToCents } from '../../money'
import { EbClient, loadEbConfig, type FetchLike } from './client'
import { CONNECTOR_ID, normalizeTransaction, type EbTransaction, type StoredAccount } from './normalize'
import type { Connector, NormalizedBatch } from '../types'

const MAX_PAGES = 200

let fetchOverride: FetchLike | undefined
/** Tests only: replace the HTTP layer with a fake Enable Banking. */
export function setEnableBankingFetch(f: FetchLike | undefined): void {
  fetchOverride = f
}
export function ebClient(): EbClient {
  return new EbClient(loadEbConfig(), fetchOverride)
}

export function storedAccounts(secrets: Readonly<Record<string, string>>): StoredAccount[] {
  try {
    const a = JSON.parse(secrets.accounts ?? '[]')
    return Array.isArray(a) ? (a as StoredAccount[]) : []
  } catch {
    return []
  }
}

export const enableBanking: Connector = {
  id: CONNECTOR_ID,
  label: 'Banco (Enable Banking)',
  kind: 'bank',
  auth: 'psd2_consent',
  capabilities: ['accounts', 'balances', 'movements'],
  secretNames: ['session_id', 'accounts'],

  async fetch(ctx, req): Promise<NormalizedBatch> {
    const client = ebClient()
    const accounts = storedAccounts(ctx.secrets)
    const batch: NormalizedBatch = { accounts: [], movements: [], positions: [], warnings: [] }
    for (const want of req.accounts) {
      const acc = accounts.find((a) => a.refHash === want.externalRefHash)
      if (!acc) {
        batch.warnings.push('Uma conta associada já não faz parte do consentimento. Volta a ligar o banco.')
        continue
      }
      const uid = encodeURIComponent(acc.uid)
      let balanceCents: number | null = null
      try {
        const b = await client.request<{ balances?: Array<{ balance_type?: string; balance_amount?: { amount?: string } }> }>('GET', `/accounts/${uid}/balances`, { psu: req.psu })
        const pick = b.balances?.find((x) => ['CLBD', 'ITBD', 'XPCD', 'CLAV', 'ITAV'].includes(x.balance_type ?? '')) ?? b.balances?.[0]
        balanceCents = pick?.balance_amount?.amount !== undefined ? parseAmountToCents(String(pick.balance_amount.amount)) : null
      } catch {
        batch.warnings.push(`Não foi possível ler o saldo de ${acc.name}.`)
      }
      batch.accounts.push({ externalRefHash: acc.refHash, name: acc.name, currency: acc.currency, kind: acc.kind, balanceCents })

      let continuation: string | undefined
      let errors = 0
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await client.request<{ transactions?: EbTransaction[]; continuation_key?: string | null }>('GET', `/accounts/${uid}/transactions`, {
          query: { date_from: want.since, continuation_key: continuation },
          psu: req.psu,
        })
        for (const t of r.transactions ?? []) {
          const n = normalizeTransaction(acc.refHash, t)
          if (n.movement) batch.movements.push(n.movement)
          else if (n.error) errors++
        }
        continuation = r.continuation_key || undefined
        if (!continuation) break
      }
      if (errors) batch.warnings.push(`${acc.name}: ${errors} movimento(s) ignorados por dados inválidos.`)
    }
    return batch
  },
}
