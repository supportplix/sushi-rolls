export const SHIFT_EVENT = 'sushi:shift-changed'

export function notifyShiftChanged(): void {
  window.dispatchEvent(new Event(SHIFT_EVENT))
}

export interface OpenShiftInfo {
  id: string
  opened_at: string
}

const OPEN_SHIFT_KEY = 'sushi.open-shift'

/**
 * Last known open shift of the signed-in cashier. The POS needs it to allow a
 * cash sale; when the network is down the cash_shifts query may have no cached
 * answer yet, but the shell has usually resolved the shift already.
 */
export function rememberOpenShift(shift: OpenShiftInfo | null): void {
  try {
    if (shift) localStorage.setItem(OPEN_SHIFT_KEY, JSON.stringify(shift))
    else localStorage.removeItem(OPEN_SHIFT_KEY)
  } catch {
    // Storage full/unavailable must never break the POS.
  }
}

export function readOpenShift(): OpenShiftInfo | null {
  try {
    const raw = localStorage.getItem(OPEN_SHIFT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<OpenShiftInfo>
    return parsed.id ? { id: parsed.id, opened_at: parsed.opened_at ?? '' } : null
  } catch {
    return null
  }
}
