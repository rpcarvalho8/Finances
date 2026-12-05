import { NextRequest } from 'next/server'
import type { FetchRequest } from './types'

/** PSU headers for PSD2 (only when a person started the request). Never stored. */
export function psuFrom(req: NextRequest): FetchRequest['psu'] {
  const fwd = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  const ip = fwd || req.ip || null
  return { ipAddress: ip && /^[0-9a-fA-F:.]{3,45}$/.test(ip) ? ip : null, userAgent: req.headers.get('user-agent') }
}
