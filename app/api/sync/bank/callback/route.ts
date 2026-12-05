// D1: the bank redirects here after the PSD2 consent (this URL is the one registered
// in the Enable Banking application). The person must be logged in: the consent is
// matched to a pending connection of their own household by its random state.
import { NextRequest, NextResponse } from 'next/server'
import { withAuth } from '@/lib/auth/guard'
import { LedgerError } from '@/lib/ledger'
import { completeBankConsent, failBankConsent } from '@/lib/connectors/enablebanking/flow'
import { psuFrom } from '@/lib/connectors/http'

export const dynamic = 'force-dynamic'

function back(req: NextRequest, params: Record<string, string>): NextResponse {
  const url = new URL('/ligacoes', req.nextUrl.origin)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  return NextResponse.redirect(url, 303)
}

export const GET = withAuth(async (req: NextRequest, _ctx, user) => {
  const q = req.nextUrl.searchParams
  const state = q.get('state') ?? ''
  const error = q.get('error')
  if (error) {
    await failBankConsent(user.householdId, state, q.get('error_description') ?? error)
    return back(req, { erro: 'O banco não autorizou o acesso.' })
  }
  try {
    const id = await completeBankConsent(user.householdId, user.userId, { code: q.get('code') ?? '', state, psu: psuFrom(req) })
    return back(req, { ok: String(id) })
  } catch (err) {
    if (err instanceof LedgerError) return back(req, { erro: err.message.slice(0, 200) })
    throw err
  }
})
