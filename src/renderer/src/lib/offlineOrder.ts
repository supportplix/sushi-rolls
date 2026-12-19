/**
 * Builds the local stand-in for a sale made while offline: the receipt must
 * print immediately, the order must be visible in the UI as pending, and the
 * exact payload must be replayed later with its original timestamp.
 */
import type { CartItem, Order, OrderItem, OrderType, Payment, Profile, RTable } from './types'
import { newId, nextLocalOrderNumber, outboxAdd } from './offline'

/**
 * Offline receipts are numbered far above any real per-day invoice number so
 * a local placeholder can never be mistaken for a server-assigned #N.
 */
export const OFFLINE_ORDER_BASE = 900000

export interface OfflineTotals {
  subtotal: number
  discount: number
  tax: number
  total: number
}

export interface OfflineOrderInput {
  payload: Record<string, unknown>
  options: Record<string, unknown>
  cart: CartItem[]
  totals: OfflineTotals
  discountType: 'none' | 'percent' | 'fixed'
  discountValue: number
  taxRate: number
  orderType: OrderType
  table: RTable | null
  customerName: string
  customerPhone: string
  customerAddress: string
  notes: string
  payMethod: string
  paidValue: number
  send: boolean
  shiftId: string | null
  profile: Profile | null
  createdAt?: string
}

export interface OfflineOrderSaved {
  order: Order
  items: OrderItem[]
  payments: Payment[]
  localNumber: number
}

function paymentStatusOf(send: boolean, paid: number, total: number): Order['payment_status'] {
  if (!send) return 'unpaid'
  if (total > 0 && paid >= total) return 'paid'
  if (paid > 0) return 'partial'
  return total === 0 ? 'paid' : 'unpaid'
}

export function buildOfflineOrder(
  input: OfflineOrderInput,
  localNumber: number,
  id: string,
  createdAt: string
): OfflineOrderSaved {
  const { totals, cart, send, paidValue, payMethod } = input
  const paid = send ? Math.min(Math.max(paidValue, 0), totals.total) : 0

  const items: OrderItem[] = cart.map((item, index) => {
    const itemId = `${id}-item-${index}`
    return {
      id: itemId,
      order_id: id,
      product_id: item.product.id,
      name_snapshot: item.product.name_ar,
      variant_name: item.variant?.name_ar ?? null,
      unit_price: item.unitPrice,
      cost_snapshot: Number(item.product.cost ?? 0),
      quantity: item.quantity,
      notes: item.notes || null,
      line_total: item.lineTotal,
      order_item_extras: item.extras.map((ex, extraIndex) => ({
        id: `${itemId}-extra-${extraIndex}`,
        order_item_id: itemId,
        extra_id: ex.extra.id,
        name_snapshot: ex.extra.name_ar,
        price: Number(ex.extra.price),
        quantity: ex.quantity
      }))
    }
  })

  const order: Order = {
    id,
    order_number: OFFLINE_ORDER_BASE + localNumber,
    daily_number: null,
    status: send ? 'sent_to_kitchen' : 'draft',
    order_type: input.orderType,
    table_id: input.orderType === 'dine_in' ? (input.table?.id ?? null) : null,
    customer_id: null,
    customer_name: input.customerName.trim() || null,
    customer_phone: input.customerPhone.trim() || null,
    customer_address: input.orderType === 'delivery' ? input.customerAddress.trim() || null : null,
    cashier_id: input.profile?.id ?? null,
    waiter_id: null,
    subtotal: totals.subtotal,
    discount_type: input.discountType === 'none' ? null : input.discountType,
    discount_value: input.discountType === 'none' ? 0 : input.discountValue,
    discount: totals.discount,
    tax_rate: input.taxRate,
    tax: totals.tax,
    total: totals.total,
    payment_status: paymentStatusOf(send, paid, totals.total),
    payment_method: send ? payMethod : null,
    notes: input.notes.trim() || null,
    cancel_reason: null,
    cancelled_by: null,
    cancelled_at: null,
    inventory_deducted_at: null,
    shift_id: input.shiftId,
    created_at: createdAt,
    updated_at: createdAt,
    completed_at: null,
    local_pending: true,
    restaurant_tables: input.table ? { number: input.table.number, zone: input.table.zone } : undefined,
    cashier: input.profile ? { full_name: input.profile.full_name } : undefined
  }

  const payments: Payment[] = send
    ? [
        {
          id: `${id}-payment`,
          order_id: id,
          method: payMethod,
          amount: paid,
          reference: null,
          shift_id: input.shiftId,
          created_by: input.profile?.id ?? null,
          created_at: createdAt
        }
      ]
    : []

  return { order, items, payments, localNumber }
}

/** Persists the sale in the outbox and returns the printable local order. */
export async function saveOfflineOrder(input: OfflineOrderInput): Promise<OfflineOrderSaved> {
  const localNumber = await nextLocalOrderNumber()
  const id = `offline-${newId()}`
  const createdAt = input.createdAt ?? new Date().toISOString()
  const saved = buildOfflineOrder(input, localNumber, id, createdAt)

  await outboxAdd({
    kind: 'order',
    args: {
      payload: {
        ...input.payload,
        // Preserved by submit_order (see 20261219090000_offline_order_replay)
        client_created_at: createdAt,
        // Idempotency key: replaying a committed order returns the original
        // row instead of duplicating the sale.
        client_ref: id
      },
      options: {
        ...input.options,
        // Keeps the replayed sale attached to the shift that took the cash
        // even if another shift is open by sync time.
        shift_id: input.shiftId
      }
    },
    createdAt,
    userId: input.profile?.id ?? null
  })

  return saved
}
