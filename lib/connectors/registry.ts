import type { Connector } from './types'

/**
 * Every live connector the app knows. D1 adds Enable Banking (ActivoBank, ABANCA,
 * Revolut), D2 adds OKX. Adding a platform = one module registered here; no schema change.
 */
export const CONNECTORS: Connector[] = []

export function getConnector(id: unknown): Connector | null {
  return CONNECTORS.find((c) => c.id === id) ?? null
}
