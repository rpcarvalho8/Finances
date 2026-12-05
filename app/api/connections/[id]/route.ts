import { NextRequest, NextResponse } from 'next/server'
import { withAuth } from '@/lib/auth/guard'
import { ledgerErrorResponse, notFound } from '@/lib/api'
import { parseId } from '@/lib/ledger'
import { revokeBankConnection } from '@/lib/connectors/enablebanking/flow'

export const dynamic = 'force-dynamic'
type Ctx = { params: { id: string } }

/** Revokes the connection: secrets deleted now, bank consent closed (best effort). History stays. */
export const DELETE = withAuth<Ctx>(async (_req: NextRequest, { params }, user) => {
  const id = parseId(params.id)
  if (id === null) return notFound()
  try {
    await revokeBankConnection(user.householdId, user.userId, id)
    return NextResponse.json({ success: true })
  } catch (err) {
    return ledgerErrorResponse(err)
  }
})
