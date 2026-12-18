import { NextRequest, NextResponse } from 'next/server'
import { stripe } from '@/lib/stripe'
import Stripe from 'stripe'
import { getClient } from '@/lib/graphqlClient'
import { gql } from 'graphql-request'
import { getSiteUrl } from '@/lib/siteUrl'
import { createClient } from '@supabase/supabase-js'
import { createServerClientSupabase } from '@/lib/supabase/server'
import { validateGiftCardCode } from '@/lib/giftCards'
import { splitGiftCard } from '@/lib/checkoutAmounts'
import { CheckoutQuoteError, quoteCheckout } from '@/lib/checkoutQuote'

function formatSessionDate(sessionDate: string | undefined, sessionId: string): string {
  if (!sessionDate) {
    return `Sessione ${sessionId}`;
  }

  try {
    const date = new Date(sessionDate);
    if (isNaN(date.getTime())) {
      return `Sessione ${sessionId}`;
    }
    return date.toLocaleDateString('it-IT');
  } catch {
    return `Sessione ${sessionId}`;
  }
}

// Query GraphQL per recuperare il payment_recipient del tour
const GET_TOUR_PAYMENT_RECIPIENT = gql`
  query GetTourPaymentRecipient($id: ID!) {
    tour(id: $id) {
      id
      PaymentRecipient
    }
  }
`

// Funzione per recuperare il payment_recipient del tour
async function getTourPaymentRecipient(tourId: string): Promise<'weshoot' | 'agency'> {
  try {
    const client = getClient()
    const data = await client.request<{ tour: { PaymentRecipient?: string } }>(
      GET_TOUR_PAYMENT_RECIPIENT,
      { id: tourId }
    )
    
    // Default to 'agency' if not specified
    return (data.tour?.PaymentRecipient as 'weshoot' | 'agency') || 'agency'
  } catch (error) {
    console.error('Error fetching tour payment recipient:', error)
    // Default to 'agency' in case of error
    return 'agency'
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    
    // `amount` è solo l'importo mostrato all'utente: serve a rilevare prezzi non aggiornati,
    // mai a decidere quanto addebitare.
    const { 
      amount, 
      tourId, 
      sessionId, 
      userId, 
      paymentType: requestedPaymentType = 'deposit', 
      quantity: requestedQuantity = 1,
      tourTitle,
      tourDestination,
      sessionDate,
      sessionEndDate,
      giftCardCode,
      promoCode,
      fbc,
      fbp,
      cancelReturnUrl,
    } = body

    // Validate required fields — userId optional for new tour bookings (guest checkout)
    const isBalancePayment = requestedPaymentType === 'balance'
    const effectiveUserId =
      userId && userId !== 'guest' ? userId : 'guest'

    if (amount === undefined || amount === null || !tourId || !sessionId) {
      console.error('❌ [CHECKOUT] Missing required fields:', {
        amount: amount,
        tourId: !!tourId,
        sessionId: !!sessionId,
      })
      return NextResponse.json(
        { error: 'Missing required fields' },
        { status: 400 }
      )
    }

    // Il saldo si legge dalla prenotazione: deve essere quella dell'utente autenticato
    if (isBalancePayment) {
      const authSupabase = await createServerClientSupabase()
      const { data: { user } } = await authSupabase.auth.getUser()
      if (!user || user.id !== userId) {
        return NextResponse.json(
          { error: 'Accedi al tuo account per pagare il saldo' },
          { status: 401 }
        )
      }
    }

    const supabaseAdmin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { autoRefreshToken: false, persistSession: false } }
    )

    // Dovuto calcolato dal server (prezzo da Strapi o saldo da bookings) + disponibilità posti
    const { paymentType, quantity, sessionPrice, sessionDeposit, grossCents } =
      await quoteCheckout(supabaseAdmin, {
        tourId,
        sessionId,
        paymentType: requestedPaymentType,
        quantity: requestedQuantity,
        userId: isBalancePayment ? userId : undefined,
        promoCode,
      })

    // Lo sconto è calcolato dal credito residuo della card, quindi non può superarlo.
    // Il webhook scala dalla card esattamente metadata.giftCardDiscount.
    let giftCardDiscount = 0
    let finalAmount = grossCents

    if (giftCardCode) {
      const validation = await validateGiftCardCode(String(giftCardCode), supabaseAdmin as any)

      if (!validation.valid || !validation.giftCard) {
        return NextResponse.json(
          { error: validation.error || 'Gift card non valida' },
          { status: 400 }
        )
      }

      const split = splitGiftCard(grossCents, validation.giftCard.remaining_balance)
      giftCardDiscount = split.discountCents
      finalAmount = split.dueCents
    }

    // If amount is 0, we can't create a Stripe session (should use zero-payment API instead)
    if (finalAmount === 0) {
      return NextResponse.json(
        { 
          error: "La gift card copre l'intero importo: ricarica la pagina e completa la prenotazione senza pagamento.",
          fullyCovered: true
        },
        { status: 400 }
      )
    }

    // Le pagine tour sono statiche e possono mostrare un prezzo superato: non si addebita
    // mai un importo diverso da quello visto, si chiede prima conferma.
    if (Math.round(Number(amount)) !== finalAmount) {
      console.warn(`⚠️ [CHECKOUT] Amount mismatch for session ${sessionId}: client ${amount}, server ${finalAmount}`)
      return NextResponse.json(
        {
          error: `L'importo è stato aggiornato: il totale da pagare è ${(finalAmount / 100).toLocaleString('it-IT', { style: 'currency', currency: 'EUR' })}. Premi di nuovo per confermare.`,
          code: 'AMOUNT_CHANGED',
          amount: finalAmount,
        },
        { status: 409 }
      )
    }

    // The webhook will validate the payment and create the booking

    // Fetch tour payment recipient from CMS
    const paymentRecipient = await getTourPaymentRecipient(tourId)
    console.log(`💳 [CHECKOUT] Payment recipient for tour ${tourId}: ${paymentRecipient}`)

    // Create Stripe Checkout Session with billing address collection
    // finalAmount is already the total for all people. Se non è divisibile per il numero di
    // persone (gift card parziale) si usa una riga unica, altrimenti si perderebbero centesimi.
    const lineQuantity = finalAmount % quantity === 0 ? quantity : 1
    const unitAmount = finalAmount / lineQuantity

    // Both platform and connected agency accounts have card, Klarna, SEPA, and Link enabled
    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      payment_method_types: ['card', 'klarna', 'sepa_debit', 'link'],
      line_items: [
        {
          price_data: {
            currency: 'eur',
            product_data: {
              name: `${tourTitle || `Tour ${tourId}`}`,
              description: `${formatSessionDate(sessionDate, sessionId)}${quantity > 1 ? ` (${quantity} persone)` : ''}`,
            },
            unit_amount: unitAmount,
          },
          quantity: lineQuantity,
        },
      ],
      mode: 'payment',
      // Raccogliamo i dati di fatturazione per la legislazione italiana
      billing_address_collection: 'required',
      // Aggiungiamo campi personalizzati per i dati fiscali italiani
      custom_fields: [
        {
          key: 'fiscal_code',
          label: {
            type: 'custom',
            custom: 'Codice Fiscale',
          },
          type: 'text',
          optional: false,
        },
        {
          key: 'vat_number',
          label: {
            type: 'custom',
            custom: 'Partita IVA (opzionale)',
          },
          type: 'text',
          optional: true,
        },
        {
          key: 'phone_number',
          label: {
            type: 'custom',
            custom: 'Numero di cellulare',
          },
          type: 'text',
          optional: false,
        },
      ],
      // Personalizziamo i messaggi per l'Italia
      locale: 'it',
      success_url: `${getSiteUrl()}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${getSiteUrl()}/checkout/cancelled?return=${encodeURIComponent(cancelReturnUrl || '/viaggi-fotografici')}`,
      metadata: {
        userId: effectiveUserId,
        tourId,
        sessionId,
        paymentType,
        quantity: quantity.toString(),
        tourTitle: tourTitle || '',
        tourDestination: tourDestination || '',
        sessionDate: sessionDate || '',
        sessionEndDate: sessionEndDate || '',
        sessionPrice: sessionPrice.toString(),
        sessionDeposit: sessionDeposit.toString(),
        giftCardCode: giftCardCode || '',
        giftCardDiscount: giftCardDiscount.toString(),
        originalAmount: grossCents.toString(), // Prezzo prima della gift card
        paymentRecipient,
        fbc: fbc || '',
        fbp: fbp || '',
      },
    }
    
    // Add Stripe Connect parameters if payment goes to agency
    if (paymentRecipient === 'agency') {
      const agencyAccountId = process.env.STRIPE_CONNECT_AGENCY_ACCOUNT_ID
      
      if (!agencyAccountId) {
        console.error('❌ [CHECKOUT] STRIPE_CONNECT_AGENCY_ACCOUNT_ID not configured')
        return NextResponse.json(
          { error: 'Payment configuration error' },
          { status: 500 }
        )
      }
      
      // Calculate platform fee if configured (optional)
      const platformFeePercent = parseFloat(process.env.STRIPE_PLATFORM_FEE_PERCENT || '0')
      const platformFeeAmount = platformFeePercent > 0 
        ? Math.round(finalAmount * (platformFeePercent / 100))
        : 0
      
      console.log(`🏢 [CHECKOUT] Routing to agency account: ${agencyAccountId}`)
      if (platformFeeAmount > 0) {
        console.log(`💰 [CHECKOUT] Platform fee: ${platformFeeAmount / 100}€ (${platformFeePercent}%)`)
      }
      
      // Add payment_intent_data for Stripe Connect
      sessionParams.payment_intent_data = {
        on_behalf_of: agencyAccountId,
        transfer_data: {
          destination: agencyAccountId,
        },
        ...(platformFeeAmount > 0 && {
          application_fee_amount: platformFeeAmount,
        }),
      }
    } else {
      console.log(`📸 [CHECKOUT] Payment stays on WeShoot account`)
    }

    const checkoutSession = await stripe.checkout.sessions.create(sessionParams)

    return NextResponse.json({
      url: checkoutSession.url,
    })

  } catch (error) {
    if (error instanceof CheckoutQuoteError) {
      return NextResponse.json({ error: error.message }, { status: error.status })
    }
    console.error('Error creating checkout session:', error)
    return NextResponse.json(
      { 
        error: 'Internal server error',
        details: error instanceof Error ? error.message : 'Unknown error'
      },
      { status: 500 }
    )
  }
}
