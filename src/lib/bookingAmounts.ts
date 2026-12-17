/**
 * Importi delle prenotazioni.
 *
 * Sul DB `total_amount`, `deposit_amount` e `amount_paid` sono in centesimi e
 * si riferiscono a TUTTI i partecipanti; i prezzi Strapi sono in euro a persona.
 */

export interface BookingAmounts {
  status: string
  quantity?: number | null
  total_amount?: number | null
  deposit_amount?: number | null
  amount_paid?: number | null
}

/** Numero di partecipanti, 1 se assente o non valido. */
export function getBookingQuantity(quantity?: number | null): number {
  return Number.isInteger(quantity) && quantity > 0 ? quantity : 1
}

/** Da euro a persona a centesimi interi per tutti i partecipanti. */
export function toBookingCents(pricePerPerson: number, quantity?: number | null): number {
  return Math.round(pricePerPerson * 100) * getBookingQuantity(quantity)
}

/**
 * Importo già versato dal cliente, in centesimi.
 *
 * `amount_paid` è la fonte principale: webhook Stripe e zero-payment lo scrivono
 * sempre, gift card inclusa. Lo stato serve solo quando un admin lo ha cambiato
 * a mano (es. bonifico), perché in quel caso `amount_paid` non viene aggiornato.
 */
export function getAmountPaid(booking: BookingAmounts): number {
  const recorded = Math.max(booking.amount_paid || 0, 0)

  switch (booking.status) {
    case 'cancelled':
    case 'refunded':
      return 0
    case 'fully_paid':
    case 'completed':
      // Mai meno del totale; di più se il cliente ha un credito
      return Math.max(recorded, booking.total_amount || 0)
    case 'deposit_paid':
      return recorded || booking.deposit_amount || 0
    default:
      return recorded
  }
}

/** Saldo ancora dovuto, in centesimi. Zero se annullata o rimborsata. */
export function getBalanceDue(booking: BookingAmounts): number {
  if (booking.status === 'cancelled' || booking.status === 'refunded') return 0
  return Math.max((booking.total_amount || 0) - getAmountPaid(booking), 0)
}

/** Ricalcola gli importi (in centesimi) spostando la prenotazione su un'altra sessione. */
export function calculateSessionChange(
  booking: BookingAmounts,
  newSession: { price: number; deposit: number }
) {
  const newTotal = toBookingCents(newSession.price, booking.quantity)
  const newDeposit = toBookingCents(newSession.deposit, booking.quantity)
  const amountPaid = getAmountPaid(booking)

  let status: 'fully_paid' | 'deposit_paid' | 'pending' = 'pending'
  if (amountPaid >= newTotal) {
    status = 'fully_paid'
  } else if (amountPaid >= newDeposit) {
    status = 'deposit_paid'
  }

  return {
    newTotal,
    newDeposit,
    amountPaid,
    priceDifference: newTotal - (booking.total_amount || 0),
    remainingBalance: Math.max(newTotal - amountPaid, 0),
    credit: Math.max(amountPaid - newTotal, 0),
    status,
  }
}
