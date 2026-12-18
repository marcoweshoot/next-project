'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { CreditCard, Loader2 } from 'lucide-react'
import { getFbCookies, trackAddPaymentInfo } from '@/utils/facebook'
import { trackCheckoutFunnel } from '@/utils/checkoutFunnel'

interface StripeCheckoutButtonProps {
  amount: number
  tourId: string
  sessionId: string
  userId?: string
  paymentType: 'deposit' | 'balance' | 'full'
  quantity?: number
  tourTitle?: string
  tourDestination?: string
  sessionDate?: string
  sessionEndDate?: string
  giftCardCode?: string
  promoCode?: string
  cancelReturnUrl?: string
  onSuccess?: () => void
  onError?: (error: string) => void
}

export function StripeCheckoutButton({
  amount: displayedAmount,
  tourId,
  sessionId,
  userId,
  paymentType,
  quantity = 1,
  tourTitle,
  tourDestination,
  sessionDate,
  sessionEndDate,
  giftCardCode,
  promoCode,
  cancelReturnUrl,
  onSuccess,
  onError,
}: StripeCheckoutButtonProps) {
  const [loading, setLoading] = useState(false)
  // Importo corretto dal server quando quello mostrato non è aggiornato: il click
  // successivo lo conferma. Vale solo finché non cambia la selezione (displayedAmount).
  const [serverAmount, setServerAmount] = useState<{ displayed: number; amount: number } | null>(null)
  const amount =
    serverAmount?.displayed === displayedAmount ? serverAmount.amount : Math.round(displayedAmount)

  const handleCheckout = async () => {
    setLoading(true)
    
    try {
      const { fbc, fbp } = getFbCookies()

      // Crea checkout session
      const response = await fetch('/api/stripe/create-checkout-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount,
          tourId,
          sessionId,
          userId: userId || 'guest',
          paymentType,
          quantity,
          tourTitle,
          tourDestination,
          sessionDate,
          sessionEndDate,
          giftCardCode,
          promoCode,
          fbc,
          fbp,
          cancelReturnUrl,
        }),
      })

      const { url, error, code, amount: updatedAmount } = await response.json()

      if (code === 'AMOUNT_CHANGED') {
        setServerAmount({ displayed: displayedAmount, amount: updatedAmount })
      }

      if (error) {
        trackCheckoutFunnel({
          step: 'checkout_error',
          tourId,
          sessionId,
          error,
          metaEvent: 'diagnostic',
        })
        throw new Error(error)
      }

      const paymentValue = amount / 100
      if (tourTitle && paymentValue > 0) {
        trackAddPaymentInfo({
          tourTitle,
          value: paymentValue,
          quantity,
        })
        trackCheckoutFunnel({
          step: 'stripe_redirect',
          tourId,
          sessionId,
          value: paymentValue,
          quantity,
          paymentType,
          metaEvent: 'AddPaymentInfo',
        })
      }

      // Save purchase data for Facebook Pixel tracking
      // Save to both sessionStorage and localStorage for reliability across Stripe redirect
      // Note: We don't generate event_id here - we'll use Stripe session_id as event_id
      // which is more reliable and consistent
      const purchaseData = {
        tourTitle,
        value: amount / 100, // Convert from cents
        quantity,
        tourDestination,
        sessionDate
      }
      
      try {
        sessionStorage.setItem('lastPurchase', JSON.stringify(purchaseData))
        localStorage.setItem('lastPurchase', JSON.stringify(purchaseData))
        
        if (process.env.NODE_ENV === 'development') {
          console.log('💾 [FB PIXEL] Saved purchase data to storage:', purchaseData)
          console.log('💾 [FB PIXEL] event_id will be generated from Stripe session_id on success page')
        }
      } catch (error) {
        if (process.env.NODE_ENV === 'development') {
          console.error('❌ [FB PIXEL] Failed to save purchase data:', error)
        }
      }

      // Redirect a Stripe Checkout
      window.location.href = url
      
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Checkout failed'
      trackCheckoutFunnel({
        step: 'checkout_error',
        tourId,
        sessionId,
        error: message,
        metaEvent: 'diagnostic',
      })
      onError?.(message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <Button
      onClick={handleCheckout}
      disabled={loading}
      className="w-full bg-primary hover:bg-primary/90 text-primary-foreground"
    >
      {loading ? (
        <>
          <Loader2 className="w-4 h-4 mr-2 animate-spin" />
          Elaborazione...
        </>
      ) : (
        <>
          <CreditCard className="w-4 h-4 mr-2" />
          Paga {amount / 100}€ con Stripe
        </>
      )}
    </Button>
  )
}
