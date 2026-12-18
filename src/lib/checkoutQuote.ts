/**
 * Dovuto di un checkout calcolato lato server (solo server: usa la service role).
 * Gli importi nel body del client non sono mai una fonte: il prezzo viene da Strapi,
 * il saldo dalla prenotazione su Supabase.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { gql } from 'graphql-request'
import { getClient } from '@/lib/graphqlClient'
import { validateQuantity } from '@/lib/validation'
import {
  PROMO_PARTY_SIZE,
  PROMO_PRICE_PER_PERSON,
  PROMO_ROMA_CODE,
  PROMO_ROMA_SESSION_IDS,
  PROMO_ROMA_TOUR_ID,
} from '@/graphql/queries/promo-roma'
import {
  isDepositAllowed,
  resolveDeposit,
  toCents,
  type CheckoutPaymentKind,
} from '@/lib/checkoutAmounts'

/** Errore da restituire al client con il suo status HTTP. */
export class CheckoutQuoteError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'CheckoutQuoteError'
  }
}

export interface BalanceBooking {
  id: string
  status: string
  quantity: number | null
  total_amount: number
  amount_paid: number | null
}

export interface CheckoutQuote {
  paymentType: CheckoutPaymentKind
  /** Per i saldi è sempre 1: l'importo copre già tutti i partecipanti. */
  quantity: number
  /** Euro a persona; per i saldi l'intero saldo. */
  sessionPrice: number
  /** Euro a persona; 0 per i saldi. */
  sessionDeposit: number
  /** Dovuto prima della gift card, in centesimi. */
  grossCents: number
  /** Solo per i saldi: la prenotazione da saldare. */
  booking?: BalanceBooking
}

interface CmsSession {
  id: string
  maxPax?: number | null
  status?: string | null
  price?: number | null
  deposit?: number | null
  currency?: string | null
  tour?: { id: string } | null
}

const GET_CHECKOUT_SESSION = gql`
  query GetCheckoutSession($id: ID!) {
    session(id: $id) {
      id
      maxPax
      status
      price
      deposit
      currency
      tour {
        id
      }
    }
  }
`

const SOLD_OUT_STATUSES = ['soldout', 'sold_out', 'closed', 'waitinglist', 'waiting_list']

const PAYMENT_KINDS: readonly unknown[] = ['deposit', 'full', 'balance']

async function fetchCmsSession(sessionId: string): Promise<CmsSession> {
  let session: CmsSession | null
  try {
    const data = await getClient().request<{ session: CmsSession | null }>(GET_CHECKOUT_SESSION, {
      id: sessionId,
    })
    session = data.session
  } catch (error) {
    // Senza CMS non c'è un prezzo affidabile: meglio fermarsi che fidarsi del client
    console.error(`❌ [CHECKOUT QUOTE] CMS unavailable for session ${sessionId}:`, error)
    throw new CheckoutQuoteError('Servizio momentaneamente non disponibile. Riprova tra qualche minuto.', 503)
  }
  if (!session) throw new CheckoutQuoteError('Sessione non trovata.', 404)
  return session
}

async function quoteBalance(
  supabase: SupabaseClient,
  params: { tourId: string; sessionId: string; userId: string }
): Promise<CheckoutQuote> {
  // Stessi filtri e ordine del webhook: deve essere la prenotazione che verrà saldata
  const { data, error } = await supabase
    .from('bookings')
    .select('id, status, quantity, total_amount, amount_paid')
    .eq('user_id', params.userId)
    .eq('tour_id', params.tourId)
    .eq('session_id', params.sessionId)
    .eq('status', 'deposit_paid')
    .order('created_at', { ascending: false })
    .limit(1)

  if (error) {
    console.error('❌ [CHECKOUT QUOTE] Error reading booking:', error)
    throw new CheckoutQuoteError('Errore nel recupero della prenotazione.', 500)
  }

  const booking = data?.[0] as BalanceBooking | undefined
  if (!booking) throw new CheckoutQuoteError('Nessuna prenotazione con saldo da pagare.', 404)

  const grossCents = Math.round((booking.total_amount || 0) - (booking.amount_paid || 0))
  if (grossCents <= 0) throw new CheckoutQuoteError('Questa prenotazione è già stata saldata.', 409)

  return {
    paymentType: 'balance',
    quantity: 1,
    sessionPrice: grossCents / 100,
    sessionDeposit: 0,
    grossCents,
    booking,
  }
}

async function assertAvailability(
  supabase: SupabaseClient,
  session: CmsSession,
  sessionId: string,
  quantity: number
): Promise<void> {
  // Blocca se il CMS segna la sessione come sold-out/waitinglist/closed
  if (session.status && SOLD_OUT_STATUSES.includes(session.status.toLowerCase())) {
    console.warn(`⛔ [CHECKOUT QUOTE] Session ${sessionId} not bookable (status: ${session.status})`)
    throw new CheckoutQuoteError('Questa sessione non è più disponibile per la prenotazione.', 409)
  }

  if (session.maxPax == null) return

  const { data: bookings } = await supabase
    .from('bookings')
    .select('quantity')
    .eq('session_id', sessionId)
    .not('status', 'in', '("cancelled","refunded")')
  if (!bookings) return

  const totalBooked = bookings.reduce((sum, b) => sum + (b.quantity ?? 1), 0)
  const remainingSpots = session.maxPax - totalBooked
  if (remainingSpots < quantity) {
    console.warn(
      `⛔ [CHECKOUT QUOTE] Not enough spots for session ${sessionId}: requested ${quantity}, available ${remainingSpots}`
    )
    throw new CheckoutQuoteError(
      `Posti insufficienti: richiesti ${quantity}, disponibili ${Math.max(0, remainingSpots)}.`,
      409
    )
  }
}

/**
 * Calcola il dovuto e verifica che la prenotazione sia possibile.
 * Per i saldi il chiamante deve aver già verificato che `userId` sia l'utente autenticato.
 * @throws CheckoutQuoteError
 */
export async function quoteCheckout(
  supabase: SupabaseClient,
  params: {
    tourId: unknown
    sessionId: unknown
    paymentType: unknown
    quantity: unknown
    userId?: string
    promoCode?: string | null
  }
): Promise<CheckoutQuote> {
  const tourId = String(params.tourId)
  const sessionId = String(params.sessionId)

  if (!PAYMENT_KINDS.includes(params.paymentType)) {
    throw new CheckoutQuoteError('Tipo di pagamento non valido.', 400)
  }
  const paymentType = params.paymentType as CheckoutPaymentKind

  if (paymentType === 'balance') {
    if (!params.userId) throw new CheckoutQuoteError('Accedi per pagare il saldo.', 401)
    return quoteBalance(supabase, { tourId, sessionId, userId: params.userId })
  }

  const quantityCheck = validateQuantity(params.quantity as number | string)
  if (!quantityCheck.isValid) throw new CheckoutQuoteError('Numero di partecipanti non valido.', 400)
  const quantity: number = quantityCheck.sanitizedValue

  const session = await fetchCmsSession(sessionId)

  // Il tour decide chi incassa (PaymentRecipient): non può essere scelto a piacere
  if (String(session.tour?.id) !== tourId) {
    console.warn(`⛔ [CHECKOUT QUOTE] Session ${sessionId} does not belong to tour ${tourId}`)
    throw new CheckoutQuoteError('La sessione non appartiene a questo viaggio.', 400)
  }

  await assertAvailability(supabase, session, sessionId, quantity)

  // Promo "Porta un Amico": prezzo fisso, solo per due posti sulle date ammesse
  if (
    params.promoCode === PROMO_ROMA_CODE &&
    tourId === PROMO_ROMA_TOUR_ID &&
    PROMO_ROMA_SESSION_IDS.includes(sessionId) &&
    paymentType === 'full' &&
    quantity === PROMO_PARTY_SIZE
  ) {
    return {
      paymentType,
      quantity,
      sessionPrice: PROMO_PRICE_PER_PERSON,
      sessionDeposit: 0,
      grossCents: toCents(PROMO_PRICE_PER_PERSON) * quantity,
    }
  }

  const price = Number(session.price)
  if (!(price > 0) || (session.currency && session.currency.toUpperCase() !== 'EUR')) {
    console.error(`❌ [CHECKOUT QUOTE] Session ${sessionId} has no usable EUR price:`, session)
    throw new CheckoutQuoteError('Prezzo della sessione non disponibile. Contattaci per prenotare.', 409)
  }

  const deposit = resolveDeposit(price, session.deposit)
  if (paymentType === 'deposit' && !isDepositAllowed(price, deposit)) {
    throw new CheckoutQuoteError("Per questa sessione non è previsto l'acconto.", 400)
  }

  return {
    paymentType,
    quantity,
    sessionPrice: price,
    sessionDeposit: deposit,
    grossCents: toCents(paymentType === 'deposit' ? deposit : price) * quantity,
  }
}
