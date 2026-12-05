import { NextRequest, NextResponse } from 'next/server'
import { withAuth } from '@/lib/auth/guard'
import { badRequest, ledgerErrorResponse, notFound, optionalString, readJsonObject } from '@/lib/api'
import { ACCOUNT_KINDS, isIsoDate, parseId, resolveView, type AccountKind } from '@/lib/ledger'
import { listConsentAccounts } from '@/lib/connectors/enablebanking/flow'
import { mapConsentAccount, unmapConsentAccount } from '@/lib/connectors/sync'

export const dynamic = 'force-dynamic'
type Ctx = { params: { id: string } }

const REF = /^[0-9a-f]{32}$/

/** Accounts covered by the consent (name, currency; never the IBAN) and their ledger account. */
export const GET = withAuth<Ctx>(async (_req: NextRequest, { params }, user) => {
  const id = parseId(params.id)
  if (id === null) return notFound()
  try {
    return NextResponse.json(await listConsentAccounts(user.householdId, id))
  } catch (err) {
    return ledgerErrorResponse(err)
  }
})

/** { ref, account_id } or { ref, create: { name, kind, owner } }; optional sync_from (YYYY-MM-DD or null). */
export const POST = withAuth<Ctx>(async (req: NextRequest, { params }, user) => {
  const id = parseId(params.id)
  if (id === null) return notFound()
  const b = await readJsonObject(req)
  if (!b || typeof b.ref !== 'string' || !REF.test(b.ref)) return badRequest('Conta inválida')
  if (b.sync_from !== undefined && b.sync_from !== null && !isIsoDate(b.sync_from)) return badRequest('Data inicial inválida')
  try {
    const known = (await listConsentAccounts(user.householdId, id)).map((a) => a.ref)
    let create: { view: NonNullable<Awaited<ReturnType<typeof resolveView>>>; name: string; kind: AccountKind; institution?: string } | undefined
    let accountId: number | undefined
    if (b.create && typeof b.create === 'object') {
      const c = b.create as Record<string, unknown>
      const name = optionalString(c.name, 80)
      if (!name) return badRequest('Nome inválido')
      if (typeof c.kind !== 'string' || !(ACCOUNT_KINDS as readonly string[]).includes(c.kind)) return badRequest('Tipo de conta inválido')
      const view = await resolveView(user.householdId, typeof c.owner === 'string' ? c.owner : user.slug)
      if (!view) return badRequest('Pessoa desconhecida')
      const institution = optionalString(c.institution, 40)
      if (institution === null) return badRequest('Instituição inválida')
      create = { view, name, kind: c.kind as AccountKind, institution }
    } else {
      const a = parseId(String(b.account_id ?? ''))
      if (a === null) return badRequest('Conta de destino inválida')
      accountId = a
    }
    const syncFrom = b.sync_from === undefined ? undefined : (b.sync_from as string | null)
    return NextResponse.json(await mapConsentAccount(user.householdId, user.userId, id, { ref: b.ref, accountId, create, syncFrom }, known))
  } catch (err) {
    return ledgerErrorResponse(err)
  }
})

/** ?ref=… stops syncing that account (movements already imported stay). */
export const DELETE = withAuth<Ctx>(async (req: NextRequest, { params }, user) => {
  const id = parseId(params.id)
  const ref = req.nextUrl.searchParams.get('ref') ?? ''
  if (id === null || !REF.test(ref)) return notFound()
  try {
    await unmapConsentAccount(user.householdId, user.userId, id, ref)
    return NextResponse.json({ success: true })
  } catch (err) {
    return ledgerErrorResponse(err)
  }
})
