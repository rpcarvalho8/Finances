import { NextRequest, NextResponse } from 'next/server'
import { withAuth } from '@/lib/auth/guard'
import { badRequest, ledgerErrorResponse, optionalString, readJsonObject } from '@/lib/api'
import { listConnections } from '@/lib/connectors/store'
import { startBankConsent } from '@/lib/connectors/enablebanking/flow'
import { loadEbConfig } from '@/lib/connectors/enablebanking/client'
import { psuFrom } from '@/lib/connectors/http'
import { hasMasterKey } from '@/lib/secrets'

export const dynamic = 'force-dynamic'

function ebConfigError(): string | null {
  try {
    loadEbConfig()
    return null
  } catch (e) {
    return e instanceof Error ? e.message : 'Enable Banking não configurado'
  }
}

/** Status of every connection (no secrets) and whether the server is configured. */
export const GET = withAuth(async (_req: NextRequest, _ctx, user) =>
  NextResponse.json({
    connections: await listConnections(user.householdId, user.userId),
    setup: { masterKey: hasMasterKey(), enableBanking: ebConfigError() },
  }),
)

/** { aspsp, country?, label?, personal } → { connectionId, url } (open url to consent at the bank). */
export const POST = withAuth(async (req: NextRequest, _ctx, user) => {
  const b = await readJsonObject(req)
  if (!b) return badRequest('Pedido inválido')
  const aspsp = optionalString(b.aspsp, 100)
  if (!aspsp) return badRequest('Banco inválido')
  const country = b.country === undefined ? 'PT' : b.country
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country)) return badRequest('País inválido')
  const label = optionalString(b.label, 100)
  if (label === null) return badRequest('Nome inválido')
  if (!hasMasterKey()) return badRequest('Falta a chave-mestra do cofre (npm run secrets:init).', 503)
  try {
    return NextResponse.json(await startBankConsent(user.householdId, user.userId, { aspspName: aspsp, country, label, personal: b.personal !== false, psu: psuFrom(req) }))
  } catch (err) {
    return ledgerErrorResponse(err)
  }
})
