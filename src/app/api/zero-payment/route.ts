import { NextRequest, NextResponse } from 'next/server'
import { createServerClientSupabase } from '@/lib/supabase/server'
import { applyGiftCard, validateGiftCardCode } from '@/lib/giftCards'
import { createAdminSupabase } from '@/lib/supabase/admin'
import { sendEmail, generateBookingConfirmationEmail, generateGiftCardBookingAdminEmail, sendAdminNotification } from '@/lib/email'
import { sendServerEvent, UserData } from '@/lib/facebook-capi'

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { 
      tourId, 
      sessionId, 
      userId, 
      quantity, 
      paymentType, 
      giftCardCode, 
      amount,
      fbEventId,
    tourTitle,
    tourDestination,
    sessionDate,
    sessionEndDate,
    sessionPrice,
    sessionDeposit,
    fbc,
    fbp,
  } = body

    const ip = request.headers.get('x-forwarded-for') || undefined
    const userAgent = request.headers.get('user-agent') || undefined


    // Validate required fields
    if (!tourId || !sessionId || !userId || !giftCardCode) {
      return NextResponse.json(
        { error: 'Missing required fields' },
        { status: 400 }
      )
    }

    // Solo l'utente autenticato può prenotare per sé
    const authSupabase = await createServerClientSupabase()
    const { data: { user } } = await authSupabase.auth.getUser()
    if (!user || user.id !== userId) {
      return NextResponse.json(
        { error: 'Accedi al tuo account per completare la prenotazione' },
        { status: 401 }
      )
    }

    // Gli utenti non scrivono più su bookings (migrazione 0005): l'utente è verificato
    // qui sopra, da qui in poi si legge e si scrive con la service role
    const supabase = createAdminSupabase()

    // La prenotazione è gratuita solo se la gift card copre davvero l'importo
    const giftCardCovers = async (amountCents: number): Promise<string | null> => {
      const { valid, giftCard, error } = await validateGiftCardCode(String(giftCardCode), supabase as any)
      if (!valid || !giftCard) return error || 'Gift card non valida'
      if (giftCard.remaining_balance < amountCents) return 'La gift card non copre l\'intero importo'
      return null
    }

    // Verifica disponibilità posti prima di procedere (solo per nuove prenotazioni, non per saldi)
    if (paymentType !== 'balance' && sessionId && quantity) {
      const { createClient: createSupabaseClient } = await import('@supabase/supabase-js')
      const supabaseCheck = createSupabaseClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
        { auth: { autoRefreshToken: false, persistSession: false } }
      )

      const [sessionData, bookingsData] = await Promise.allSettled([
        (async () => {
          const { getClient } = await import('@/lib/graphqlClient')
          const { gql } = await import('graphql-request')
          const GET_SESSION_MAX_PAX = gql`
            query GetSessionMaxPax($id: ID!) {
              session(id: $id) {
                id
                maxPax
                status
              }
            }
          `
          const client = getClient()
          return client.request<{ session: { id: string; maxPax?: number; status?: string } }>(
            GET_SESSION_MAX_PAX,
            { id: sessionId }
          )
        })(),
        supabaseCheck
          .from('bookings')
          .select('quantity')
          .eq('session_id', sessionId)
          .not('status', 'in', '("cancelled","refunded")')
      ])

      const cmsSession = sessionData.status === 'fulfilled' ? sessionData.value?.session : null
      const bookings = bookingsData.status === 'fulfilled' ? bookingsData.value?.data : null

      const soldOutStatuses = ['soldout', 'sold_out', 'closed', 'waitinglist', 'waiting_list']
      if (cmsSession?.status && soldOutStatuses.includes((cmsSession.status).toLowerCase())) {
        console.warn(`⛔ [ZERO PAYMENT] Session ${sessionId} is marked as sold-out in CMS (status: ${cmsSession.status})`)
        return NextResponse.json(
          { error: 'Questa sessione non è più disponibile per la prenotazione.' },
          { status: 409 }
        )
      }

      if (cmsSession?.maxPax != null && bookings) {
        const totalBooked = bookings.reduce((sum: number, b: any) => sum + (b.quantity ?? 1), 0)
        const remainingSpots = cmsSession.maxPax - totalBooked
        if (remainingSpots < quantity) {
          console.warn(`⛔ [ZERO PAYMENT] Not enough spots for session ${sessionId}: requested ${quantity}, available ${remainingSpots}`)
          return NextResponse.json(
            { error: `Posti insufficienti: richiesti ${quantity}, disponibili ${Math.max(0, remainingSpots)}.` },
            { status: 409 }
          )
        }
      }
    }

    // For balance payments, we need to find the existing booking to update it
    if (paymentType === 'balance') {
      
      const { data: existingBooking } = await supabase
        .from('bookings')
        .select('id, status, amount_paid, total_amount, gift_card_code')
        .eq('user_id', userId)
        .eq('tour_id', tourId)
        .eq('session_id', sessionId)
        .eq('status', 'deposit_paid') // Only look for bookings with deposit paid
        .single()

      if (!existingBooking) {
        return NextResponse.json(
          { error: 'No existing booking found for balance payment' },
          { status: 404 }
        )
      }

      console.log('🎁 [ZERO PAYMENT API] Found existing booking:', existingBooking)

      // Il saldo si ricava dalla prenotazione, non dagli importi inviati dal browser
      const balanceDueCents = Math.max(0, existingBooking.total_amount - (existingBooking.amount_paid || 0))
      const balanceError = await giftCardCovers(balanceDueCents)
      if (balanceError) {
        return NextResponse.json({ error: balanceError }, { status: 400 })
      }

      // Update the existing booking to fully_paid
      const { data: updatedBooking, error: updateError } = await supabase
        .from('bookings')
        .update({
          status: 'fully_paid',
          amount_paid: existingBooking.total_amount, // Mark as fully paid
          updated_at: new Date().toISOString()
        })
        .eq('id', existingBooking.id)
        .select()
        .single()

      if (updateError || !updatedBooking) {
        console.error('❌ [ZERO PAYMENT API] Error updating booking:', updateError)
        return NextResponse.json(
          { error: 'Failed to update booking' },
          { status: 500 }
        )
      }

      console.log('✅ [ZERO PAYMENT API] Booking updated to fully_paid:', updatedBooking.id)

      // Apply gift card to the existing booking
      if (giftCardCode) {
        try {
          console.log('🎁 [ZERO PAYMENT API] Applying gift card to existing booking:', giftCardCode)
          
          // Create service role client for gift card operations
          const { createClient } = await import('@supabase/supabase-js')
          const serviceSupabase = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY!,
            {
              auth: {
                autoRefreshToken: false,
                persistSession: false
              }
            }
          )
          
          // Dalla card si scala solo il saldo che restava da pagare
          const giftCardDeduction = balanceDueCents
          
          console.log('🎁 [ZERO PAYMENT API] Gift card details for balance payment:', {
            sessionPrice,
            sessionDeposit,
            quantity,
            paymentType,
            giftCardDeduction
          })
          
          const result = await applyGiftCard(
            giftCardCode,
            giftCardDeduction,
            userId,
            existingBooking.id,
            serviceSupabase as any
          )

          if (!result.success) {
            console.error('❌ [ZERO PAYMENT API] Error applying gift card:', result.error)
            // Don't fail the booking if gift card application fails
          } else {
            console.log('✅ [ZERO PAYMENT API] Gift card applied successfully to existing booking')
          }
        } catch (giftCardError) {
          console.error('❌ [ZERO PAYMENT API] Exception applying gift card:', giftCardError)
          // Don't fail the booking if gift card application fails
        }
      }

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
            (existingBooking.total_amount || 0) - (existingBooking.amount_paid || 0),
            'balance',
            quantity,
            sessionDate,
            sessionEndDate
          )
          await sendEmail(customerEmailData)
          console.log('✅ [ZERO PAYMENT API] Customer balance confirmation email sent')

          // Notifica admin: saldo pagato con gift card
          // Il saldo effettivo è (prezzo - acconto) * quantità, non il prezzo intero
          const balanceAmountForAdmin = ((sessionPrice || 0) - (sessionDeposit || 0)) * (quantity || 1)
          const adminEmailData = generateGiftCardBookingAdminEmail(
            userName,
            userProfile.email,
            tourTitle || 'Tour',
            sessionDate || '',
            existingBooking.id,
            quantity || 1,
            giftCardCode,
            balanceAmountForAdmin,
            'balance'
          )
          sendAdminNotification(adminEmailData.subject, adminEmailData.html, adminEmailData.text)
            .catch(() => {}) // non-blocking, non critico
          console.log('✅ [ZERO PAYMENT API] Admin gift card balance notification sent')
        }

        // CAPI Purchase event for gift-card balance payment
        const balanceValue = ((sessionPrice || 0) - (sessionDeposit || 0)) * (quantity || 1)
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
                  num_items: quantity || 1,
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

    // For new bookings (deposit or full payment), check for duplicates
    const { data: existingBookings } = await supabase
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

    // Calculate the correct amounts based on payment type
    // IMPORTANT: total_amount should always be the FULL tour price, not just the deposit
    // The total amount is the complete price of the tour regardless of payment type
    const totalTourAmount = (sessionPrice || 0) * quantity
    
    // For deposit payment type, the amount paid is the deposit amount
    // For full payment type, the amount paid is the full tour price
    const expectedPaidAmount = paymentType === 'deposit' 
      ? (sessionDeposit || 0) * quantity 
      : (sessionPrice || 0) * quantity
    
    // La gift card copre l'intera quota: quella è l'importo pagato
    
    // IMPORTANT: When using a gift card, we need to track what was "paid" with the gift card
    // This is used for balance calculations (total - amount paid)
    // If payment type is deposit and gift card covers it, amount_paid should be the deposit amount
    // If gift card covered full payment, amount_paid should be the full tour price
    const amountPaidValue = expectedPaidAmount
    
    // Total amount of the tour (FULL price regardless of payment type or gift card)
    const totalAmount = totalTourAmount
    
    console.log('🎁 [ZERO PAYMENT API] Amount calculation:', {
      paymentType,
      sessionPrice,
      sessionDeposit,
      quantity,
      totalTourAmount,
      expectedPaidAmount,
      amountPaidValue,
      totalAmount,
      giftCardCode
    })

    const coverError = await giftCardCovers(Math.round(expectedPaidAmount * 100))
    if (coverError) {
      return NextResponse.json({ error: coverError }, { status: 400 })
    }

    // Convert to cents for database storage
    const totalAmountCents = Math.round(totalAmount * 100)
    const paidAmountCents = Math.round(amountPaidValue * 100) // Use amountPaidValue which includes gift card payment
    const depositAmountCents = Math.round(expectedPaidAmount * 100) // Expected deposit amount
    
    console.log('🎁 [ZERO PAYMENT API] Amounts in cents:', {
      totalAmountCents,
      paidAmountCents,
      depositAmountCents
    })

    console.log('🎁 [ZERO PAYMENT API] Creating booking:', {
      userId,
      tourId,
      sessionId,
      quantity,
      paymentType,
      totalAmountCents,
      paidAmountCents,
      depositAmountCents
    })

    // Create booking with enriched data
    console.log('🎁 [ZERO PAYMENT API] About to insert booking with data:', {
      user_id: userId,
      tour_id: tourId,
      session_id: sessionId,
      quantity,
      status: paymentType === 'deposit' ? 'deposit_paid' : 'fully_paid',
      gift_card_code: giftCardCode,
      payment_method: 'gift_card'
    })
    
    const { data: booking, error: bookingError } = await supabase
      .from('bookings')
      .insert({
        user_id: userId,
        tour_id: tourId,
        session_id: sessionId,
        quantity,
        status: paymentType === 'deposit' ? 'deposit_paid' : 'fully_paid',
        deposit_amount: depositAmountCents, // Convert to cents
        total_amount: totalAmountCents, // Original tour price in cents
        amount_paid: paidAmountCents, // Actual amount paid in cents (0 if gift card covers all)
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

    // Apply gift card using service role
    if (giftCardCode) {
      try {
        console.log('🎁 [ZERO PAYMENT API] Applying gift card:', giftCardCode)
        
        // Create service role client for gift card operations
        const { createClient } = await import('@supabase/supabase-js')
        const serviceSupabase = createClient(
          process.env.NEXT_PUBLIC_SUPABASE_URL!,
          process.env.SUPABASE_SERVICE_ROLE_KEY!,
          {
            auth: {
              autoRefreshToken: false,
              persistSession: false
            }
          }
        )
        
        // Calculate correct amount to deduct from gift card
        // This should be the actual amount covered by the gift card (deposit or full price)
        const giftCardDeduction = expectedPaidAmount * 100 // Convert to cents
        
        console.log('🎁 [ZERO PAYMENT API] Gift card details:', {
          sessionPrice,
          sessionDeposit,
          quantity,
          paymentType,
          totalAmount,
          expectedPaidAmount,
          giftCardDeduction
        })
        
        const result = await applyGiftCard(
          giftCardCode,
          giftCardDeduction, // Amount to deduct from gift card (deposit or full price)
          userId,
          booking.id,
          serviceSupabase as any
        )

        if (!result.success) {
          console.error('❌ [ZERO PAYMENT API] Error applying gift card:', result.error)
          // Don't fail the booking if gift card application fails
        } else {
          console.log('✅ [ZERO PAYMENT API] Gift card applied successfully')
        }
      } catch (giftCardError) {
        console.error('❌ [ZERO PAYMENT API] Exception applying gift card:', giftCardError)
        // Don't fail the booking if gift card application fails
      }
    }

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
        const confirmedAmount = paymentType === 'deposit' ? depositAmountCents : totalAmountCents
        const customerEmailData = generateBookingConfirmationEmail(
          userProfile.email,
          userName,
          tourTitle || 'Tour',
          booking.id,
          confirmedAmount,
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
      const purchaseValue = amountPaidValue > 0 ? amountPaidValue : expectedPaidAmount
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
    console.error('❌ [ZERO PAYMENT API] Error in create-zero-payment:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}