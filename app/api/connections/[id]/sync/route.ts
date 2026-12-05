import { NextRequest, NextResponse } from 'next/server'
import { withAuth } from '@/lib/auth/guard'
import { ledgerErrorResponse, notFound } from '@/lib/api'
import { parseId } from '@/lib/ledger'
import { psuFrom } from '@/lib/connectors/http'
import { syncConnection } from '@/lib/connectors/sync'

export const dynamic = 'force-dynamic'
type Ctx = { params: { id: string } }

/** Reads the bank now (read only) and adds new movements to the mapped accounts. */
export const POST = withAuth<Ctx>(async (req: NextRequest, { params }, user) => {
  const id = parseId(params.id)
  if (id === null) return notFound()
  try {
    return NextResponse.json(await syncConnection(user.householdId, user.userId, id, psuFrom(req)))
  } catch (err) {
    return ledgerErrorResponse(err)
  }
})
