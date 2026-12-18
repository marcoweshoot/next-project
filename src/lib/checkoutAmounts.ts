/**
 * Calcolo puro degli importi del checkout, senza I/O: usabile da client e server.
 * Prezzi e acconti sono in euro (come in Strapi), gli importi `*Cents` in centesimi.
 */

export type CheckoutPaymentKind = 'deposit' | 'full' | 'balance'

export const toCents = (euro: number): number => Math.round(euro * 100)

/** Sotto questa quota del prezzo l'acconto non viene proposto. */
const MIN_DEPOSIT_RATIO = 0.2

export const isDepositAllowed = (price: number, deposit: number): boolean =>
  deposit > 0 && deposit < price && deposit >= price * MIN_DEPOSIT_RATIO

/** Acconto a persona. Il fallback al 30% è lo stesso di SessionCard e TourStickyNav. */
export const resolveDeposit = (price: number, deposit?: number | null): number =>
  deposit || Math.round(price * 0.3)

/** Quota coperta dalla gift card e residuo da pagare con Stripe. */
export const splitGiftCard = (
  grossCents: number,
  remainingBalanceCents: number
): { discountCents: number; dueCents: number } => {
  const discountCents = Math.min(Math.max(0, remainingBalanceCents), grossCents)
  return { discountCents, dueCents: grossCents - discountCents }
}
