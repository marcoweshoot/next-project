import { NextRequest, NextResponse } from 'next/server'
import { createServerClientSupabase } from '@/lib/supabase/server'
import { createClient } from '@supabase/supabase-js'
import { applyGiftCard, validateGiftCardCode } from '@/lib/giftCards'
import { CheckoutQuoteError, quoteCheckout } from '@/lib/checkoutQuote'
import { sendEmail, generateBookingConfirmationEmail, generateGiftCardBookingAdminEmail, sendAdminNotification } from '@/lib/email'
import { sendServerEvent, UserData } from '@/lib/facebook-capi'

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    // Prezzi e importi del body vengono ignorati: il dovuto lo calcola quoteCheckout
    const { 
      tourId, 
      sessionId, 
      userId, 
      quantity: requestedQuantity = 1, 
      paymentType: requestedPaymentType = 'full', 
      giftCardCode: requestedGiftCardCode, 
      fbEventId,
      tourTitle,
      tourDestination,
      sessionDate,
      sessionEndDate,
      fbc,
      fbp,
    } = body

    const ip = request.headers.get('x-forwarded-for') || undefined
    const userAgent = request.headers.get('user-agent') || undefined

    // Validate required fields
    if (!tourId || !sessionId || !userId || !requestedGiftCardCode) {
      return NextResponse.json(
        { error: 'Missing required fields' },
        { status: 400 }
      )
    }

    const authSupabase = await createServerClientSupabase()
    const { data: { user } } = await authSupabase.auth.getUser()
    if (!user || user.id !== userId) {
      return NextResponse.json(
        { error: 'Accedi al tuo account per completare la prenotazione' },
        { status: 401 }
      )
    }

    // L'utente è verificato qui sopra: da qui in poi si scrive con la service role
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { autoRefreshToken: false, persistSession: false } }
    )

    const quote = await quoteCheckout(supabase, {
      tourId,
      sessionId,
      paymentType: requestedPaymentType,
      quantity: requestedQuantity,
      userId: user.id,
    })
    const { paymentType, quantity, sessionPrice, sessionDeposit, grossCents } = quote

    // Doppio invio di una nuova prenotazione. Va controllato prima della gift card: il primo
    // invio può averla esaurita e il secondo risulterebbe un errore.
    const giftCardCode = String(requestedGiftCardCode).replace(/-/g, '').toUpperCase()
    const { data: existingBookings } = quote.booking ? { data: null } : await supabase
      .from('bookings')
      .select('id, created_at')
      .eq('user_id', userId)
      .eq('tour_id', tourId)
      .eq('session_id', sessionId)
      .eq('gift_card_code', giftCardCode)
      .order('created_at', { ascending: false })
      .limit(1)

    if (existingBookings && existingBookings.length > 0) {
      const lastBooking = existingBookings[0]
      const timeDiff = Date.now() - new Date(lastBooking.created_at).getTime()
      
      // If booking was created less than 30 seconds ago, it's likely a duplicate
      if (timeDiff < 30000) {
        console.log('🚫 [ZERO PAYMENT API] Duplicate booking prevented:', {
          existingBookingId: lastBooking.id,
          timeDiff: timeDiff + 'ms'
        })
        return NextResponse.json({ 
          success: true, 
          bookingId: lastBooking.id,
          message: 'Booking already exists (duplicate prevented)'
        })
      }
    }

    const validation = await validateGiftCardCode(giftCardCode, supabase as any)
    if (!validation.valid || !validation.giftCard) {
      return NextResponse.json(
        { error: validation.error || 'Gift card non valida' },
        { status: 400 }
      )
    }
    if (validation.giftCard.remaining_balance < grossCents) {
      return NextResponse.json(
        { error: "Il credito della gift card non copre l'intero importo" },
        { status: 409 }
      )
    }

    // For balance payments, we need to update the existing booking
    if (quote.booking) {
      const existingBooking = quote.booking

      // Il filtro sullo status evita di saldare (e scalare la card) due volte
      const { data: updatedBooking, error: updateError } = await supabase
        .from('bookings')
        .update({
          status: 'fully_paid',
          amount_paid: existingBooking.total_amount, // Mark as fully paid
          updated_at: new Date().toISOString()
        })
        .eq('id', existingBooking.id)
        .eq('status', 'deposit_paid')
        .select('id')
        .maybeSingle()

      if (updateError || !updatedBooking) {
        console.error('❌ [ZERO PAYMENT API] Error updating booking:', updateError)
        return NextResponse.json(
          { error: 'Failed to update booking' },
          { status: updateError ? 500 : 409 }
        )
      }

      const result = await applyGiftCard(
        giftCardCode,
        grossCents,
        user.id,
        existingBooking.id,
        supabase as any,
        { requireFullCoverage: true }
      )

      if (!result.success) {
        console.error('❌ [ZERO PAYMENT API] Error applying gift card:', result.error)
        // Senza gift card il saldo non è pagato: si ripristina la prenotazione
        const { error: rollbackError } = await supabase
          .from('bookings')
          .update({
            status: existingBooking.status,
            amount_paid: existingBooking.amount_paid,
            updated_at: new Date().toISOString()
          })
          .eq('id', existingBooking.id)
        if (rollbackError) {
          console.error(`❌ [ZERO PAYMENT API] ROLLBACK FAILED: booking ${existingBooking.id} is marked as paid but the gift card was not charged`, rollbackError)
        }
        return NextResponse.json(
          { error: result.error || "Errore nell'applicazione della gift card" },
          { status: 409 }
        )
      }

      console.log('✅ [ZERO PAYMENT API] Balance paid with gift card for booking:', existingBooking.id)

      const bookingQuantity = existingBooking.quantity || 1
      const balanceValue = grossCents / 100

      // Invia conferma pagamento saldo al cliente + CAPI Purchase (non-blocking)
      try {
        const { data: userProfile } = await supabase
          .from('profiles')
          .select('first_name, last_name, email, mobile_phone')
          .eq('id', userId)
          .single()

        if (userProfile?.email) {
          const userName = `${userProfile.first_name || ''} ${userProfile.last_name || ''}`.trim() || 'Cliente'
          const customerEmailData = generateBookingConfirmationEmail(
            userProfile.email,
            userName,
            tourTitle || 'Tour',
            existingBooking.id,
            grossCents,
            'balance',
            bookingQuantity,
            sessionDate,
            sessionEndDate
          )
          await sendEmail(customerEmailData)
          console.log('✅ [ZERO PAYMENT API] Customer balance confirmation email sent')

          // Notifica admin: saldo pagato con gift card
          const adminEmailData = generateGiftCardBookingAdminEmail(
            userName,
            userProfile.email,
            tourTitle || 'Tour',
            sessionDate || '',
            existingBooking.id,
            bookingQuantity,
            giftCardCode,
            balanceValue,
            'balance'
          )
          sendAdminNotification(adminEmailData.subject, adminEmailData.html, adminEmailData.text)
            .catch(() => {}) // non-blocking, non critico
          console.log('✅ [ZERO PAYMENT API] Admin gift card balance notification sent')
        }

        // CAPI Purchase event for gift-card balance payment
        if (balanceValue > 0) {
          const capiUserData: UserData = {
            external_id: userId,
            em: userProfile?.email || undefined,
            fn: userProfile?.first_name || undefined,
            ln: userProfile?.last_name || undefined,
            ph: userProfile?.mobile_phone || undefined,
            client_ip_address: ip,
            client_user_agent: userAgent,
            fbc: fbc || undefined,
            fbp: fbp || undefined,
          }
          ;(async () => {
            try {
              await sendServerEvent({
                event_name: 'Purchase',
                event_id: fbEventId || `giftcard_balance_${existingBooking.id}`,
                event_source_url: request.headers.get('referer') || `${process.env.NEXT_PUBLIC_SITE_URL}/`,
                user_data: capiUserData,
                custom_data: {
                  value: balanceValue,
                  currency: 'EUR',
                  content_name: tourTitle || '',
                  content_category: 'Viaggi Fotografici',
                  num_items: bookingQuantity,
                  order_id: existingBooking.id,
                },
              })
            } catch (capiError) {
              if (process.env.NODE_ENV === 'development') {
                console.error('❌ [ZERO PAYMENT API] Failed to send CAPI Purchase event (balance):', capiError)
              }
            }
          })()
        }
      } catch (emailError) {
        console.error('❌ [ZERO PAYMENT API] Exception sending customer confirmation email:', emailError)
      }

      return NextResponse.json({
        success: true,
        bookingId: existingBooking.id,
        message: 'Balance payment completed successfully with gift card'
      })
    }

    // total_amount è sempre il prezzo pieno del viaggio, anche se si paga solo l'acconto.
    // amount_paid include la quota coperta dalla gift card: serve a calcolare il saldo.
    const totalAmountCents = Math.round(sessionPrice * 100) * quantity
    const totalTourAmount = totalAmountCents / 100

    const { data: booking, error: bookingError } = await supabase
      .from('bookings')
      .insert({
        user_id: userId,
        tour_id: tourId,
        session_id: sessionId,
        quantity,
        status: paymentType === 'deposit' ? 'deposit_paid' : 'fully_paid',
        deposit_amount: grossCents,
        total_amount: totalAmountCents, // Original tour price in cents
        amount_paid: grossCents,
        payment_method: 'gift_card',
        gift_card_code: giftCardCode,
        // Add enriched data for better display
        tour_title: tourTitle,
        tour_destination: tourDestination,
        session_date: sessionDate,
        session_end_date: sessionEndDate,
        session_price: sessionPrice,
        session_deposit: sessionDeposit,
        created_at: new Date().toISOString()
      })
      .select()
      .single()
      
    console.log('🎁 [ZERO PAYMENT API] Supabase insert result:', {
      booking: booking ? { id: booking.id, created_at: booking.created_at } : null,
      error: bookingError ? { code: bookingError.code, message: bookingError.message } : null
    })

    if (bookingError || !booking) {
      console.error('❌ [ZERO PAYMENT API] Error creating booking:', bookingError)
      
      // Check if it's a duplicate constraint violation
      if (bookingError?.code === '23505' && bookingError?.message?.includes('unique_booking_user_tour_session')) {
        console.log('🚫 [ZERO PAYMENT API] Duplicate booking blocked by constraint')
        return NextResponse.json(
          { error: 'Booking already exists for this tour and session' },
          { status: 409 }
        )
      }
      
      return NextResponse.json(
        { error: 'Failed to create booking' },
        { status: 500 }
      )
    }

    console.log('✅ [ZERO PAYMENT API] Booking created:', booking.id)

    const result = await applyGiftCard(
      giftCardCode,
      grossCents,
      user.id,
      booking.id,
      supabase as any,
      { requireFullCoverage: true }
    )

    if (!result.success) {
      console.error('❌ [ZERO PAYMENT API] Error applying gift card:', result.error)
      // Senza gift card la prenotazione non è pagata: si elimina quella appena creata
      const { error: rollbackError } = await supabase.from('bookings').delete().eq('id', booking.id)
      if (rollbackError) {
        console.error(`❌ [ZERO PAYMENT API] ROLLBACK FAILED: booking ${booking.id} exists but the gift card was not charged`, rollbackError)
      }
      return NextResponse.json(
        { error: result.error || "Errore nell'applicazione della gift card" },
        { status: 409 }
      )
    }

    console.log('✅ [ZERO PAYMENT API] Gift card applied successfully')

    // Invia conferma prenotazione al cliente + CAPI Purchase (non-blocking)
    try {
      const { data: userProfile } = await supabase
        .from('profiles')
        .select('first_name, last_name, email, mobile_phone')
        .eq('id', userId)
        .single()

      if (userProfile?.email) {
        const userName = `${userProfile.first_name || ''} ${userProfile.last_name || ''}`.trim() || 'Cliente'
        const confirmedPaymentType = paymentType === 'deposit' ? 'deposit' : 'full'
        const customerEmailData = generateBookingConfirmationEmail(
          userProfile.email,
          userName,
          tourTitle || 'Tour',
          booking.id,
          grossCents,
          confirmedPaymentType,
          quantity,
          sessionDate,
          sessionEndDate
        )
        await sendEmail(customerEmailData)
        console.log('✅ [ZERO PAYMENT API] Customer booking confirmation email sent')

        // Notifica admin: nuova prenotazione con gift card
        const adminEmailData = generateGiftCardBookingAdminEmail(
          userName,
          userProfile.email,
          tourTitle || 'Tour',
          sessionDate || '',
          booking.id,
          quantity || 1,
          giftCardCode,
          totalTourAmount,
          confirmedPaymentType
        )
        sendAdminNotification(adminEmailData.subject, adminEmailData.html, adminEmailData.text)
          .catch(() => {}) // non-blocking, non critico
        console.log('✅ [ZERO PAYMENT API] Admin gift card booking notification sent')
      }

      // CAPI Purchase event for gift-card new booking
      const purchaseValue = grossCents / 100
      if (purchaseValue > 0) {
        const capiUserData: UserData = {
          external_id: userId,
          em: userProfile?.email || undefined,
          fn: userProfile?.first_name || undefined,
          ln: userProfile?.last_name || undefined,
          ph: userProfile?.mobile_phone || undefined,
          client_ip_address: ip,
          client_user_agent: userAgent,
          fbc: fbc || undefined,
          fbp: fbp || undefined,
        }
        ;(async () => {
          try {
            await sendServerEvent({
              event_name: 'Purchase',
              event_id: fbEventId || `giftcard_new_${booking.id}`,
              event_source_url: request.headers.get('referer') || `${process.env.NEXT_PUBLIC_SITE_URL}/`,
              user_data: capiUserData,
              custom_data: {
                value: purchaseValue,
                currency: 'EUR',
                content_name: tourTitle || '',
                content_category: 'Viaggi Fotografici',
                num_items: quantity || 1,
                order_id: booking.id,
              },
            })
          } catch (capiError) {
            if (process.env.NODE_ENV === 'development') {
              console.error('❌ [ZERO PAYMENT API] Failed to send CAPI Purchase event (new booking):', capiError)
            }
          }
        })()
      }
    } catch (emailError) {
      console.error('❌ [ZERO PAYMENT API] Exception sending customer confirmation email:', emailError)
    }

    return NextResponse.json({
      success: true,
      bookingId: booking.id,
      message: 'Booking created successfully with gift card payment'
    })

  } catch (error) {
    if (error instanceof CheckoutQuoteError) {
      return NextResponse.json({ error: error.message }, { status: error.status })
    }
    console.error('❌ [ZERO PAYMENT API] Error in create-zero-payment:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}