/**
 * Pure mapping from Enable Banking (Berlin Group style) payloads to the app's
 * normalised types. No I/O here, so it is easy to test with synthetic data.
 */
import { parseAmountToCents } from '../../money'
import type { AccountKind } from '../../ledger'
import type { NormalizedMovement } from '../types'
import { hashExternalRef } from '../refs'

export const CONNECTOR_ID = 'enablebanking'

export type EbAmount = { amount?: string | number; currency?: string }
export type EbTransaction = {
  entry_reference?: string | null
  transaction_id?: string | null
  transaction_amount?: EbAmount
  credit_debit_indicator?: 'CRDT' | 'DBIT' | string | null
  status?: string | null
  booking_date?: string | null
  value_date?: string | null
  transaction_date?: string | null
  remittance_information?: string[] | null
  creditor?: { name?: string | null } | null
  debtor?: { name?: string | null } | null
  bank_transaction_code?: { description?: string | null } | null
  note?: string | null
}

export type EbSessionAccount = {
  uid: string
  account_id?: { iban?: string | null; other?: { identification?: string | null } | null } | null
  name?: string | null
  product?: string | null
  currency?: string | null
  cash_account_type?: string | null
}

/** What is kept (encrypted) about each account of a session. Never the IBAN itself. */
export type StoredAccount = { uid: string; refHash: string; name: string; currency: string; kind: AccountKind }

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/

export function accountKind(cashAccountType: string | null | undefined): AccountKind {
  switch ((cashAccountType ?? '').toUpperCase()) {
    case 'SVGS':
    case 'MOMA':
      return 'savings'
    case 'LOAN':
    case 'CARD':
      return 'liability'
    default:
      return 'checking'
  }
}

/** Account → stored form. The ref hash uses the IBAN when present, so it is stable across consents. */
export function toStoredAccount(a: EbSessionAccount): StoredAccount {
  const iban = a.account_id?.iban?.replace(/\s/g, '') || a.account_id?.other?.identification || null
  const tail = iban ? ` ···${iban.slice(-4)}` : ''
  const base = (a.name || a.product || 'Conta').trim().slice(0, 60)
  return {
    uid: a.uid,
    refHash: hashExternalRef(CONNECTOR_ID, iban ?? `uid:${a.uid}`),
    name: `${base}${tail}`,
    currency: (a.currency || 'EUR').toUpperCase().slice(0, 3),
    kind: accountKind(a.cash_account_type),
  }
}

function description(t: EbTransaction): string {
  const parts = [
    ...(t.remittance_information ?? []),
    t.credit_debit_indicator === 'DBIT' ? t.creditor?.name : t.debtor?.name,
    t.bank_transaction_code?.description,
    t.note,
  ]
    .map((s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : ''))
    .filter(Boolean)
  const unique = parts.filter((p, i) => parts.indexOf(p) === i)
  return (unique.join(' · ') || 'Movimento sem descrição').slice(0, 500)
}

export type NormalizeResult = { movement: NormalizedMovement | null; error: string | null }

/** One transaction → one movement. Pending (non-booked) ones are skipped, not errors. */
export function normalizeTransaction(accountRefHash: string, t: EbTransaction): NormalizeResult {
  if (t.status && t.status !== 'BOOK') return { movement: null, error: null }
  const date = (t.booking_date || t.value_date || t.transaction_date || '').slice(0, 10)
  if (!ISO_DATE.test(date)) return { movement: null, error: 'Movimento sem data' }
  const raw = t.transaction_amount?.amount
  const abs = parseAmountToCents(typeof raw === 'number' ? raw : String(raw ?? '').trim())
  if (abs === null) return { movement: null, error: `Valor inválido em ${date}` }
  let cents = Math.abs(abs)
  if (t.credit_debit_indicator === 'DBIT') cents = -cents
  else if (t.credit_debit_indicator !== 'CRDT') cents = abs // no indicator: trust the sign given
  const valueOn = t.value_date && ISO_DATE.test(t.value_date) ? t.value_date.slice(0, 10) : null
  const extId = t.entry_reference || t.transaction_id || null
  return {
    movement: {
      accountRefHash,
      externalIdHash: extId ? hashExternalRef(CONNECTOR_ID, `${accountRefHash}:${extId}`) : null,
      bookedOn: date,
      valueOn,
      description: description(t),
      amountCents: cents,
      currency: (t.transaction_amount?.currency || 'EUR').toUpperCase().slice(0, 3),
    },
    error: null,
  }
}
