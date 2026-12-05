import { NextRequest, NextResponse } from 'next/server'
import { withAuth } from '@/lib/auth/guard'
import { badRequest, ledgerErrorResponse } from '@/lib/api'
import { listAspsps } from '@/lib/connectors/enablebanking/flow'

export const dynamic = 'force-dynamic'

/** Banks Enable Banking offers for a country (default PT). */
export const GET = withAuth(async (req: NextRequest) => {
  const country = req.nextUrl.searchParams.get('country') ?? 'PT'
  if (!/^[A-Z]{2}$/.test(country)) return badRequest('País inválido')
  try {
    return NextResponse.json(await listAspsps(country))
  } catch (err) {
    return ledgerErrorResponse(err)
  }
})
