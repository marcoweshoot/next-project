/**
 * Gift Card Utilities
 * Handles gift card code generation, validation, and application
 */

import { createClient } from '@supabase/supabase-js'

export interface GiftCard {
  id: string
  code: string
  amount: number // in cents
  remaining_balance: number // in cents
  purchaser_user_id: string | null
  redeemed_by_user_id: string | null
  recipient_email: string | null
  status: 'active' | 'used' | 'expired' | 'cancelled'
  expires_at: string | null
  stripe_session_id: string | null
  stripe_payment_intent_id: string | null
  created_at: string
  updated_at: string
}

export interface GiftCardTransaction {
  id: string
  gift_card_id: string
  booking_id: string | null
  user_id: string | null
  amount_used: number // in cents
  created_at: string
}

/**
 * Generate a unique gift card code
 * Format: XXXXXXXXXXXX (12 characters, no ambiguous chars)
 */
export function generateGiftCardCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // No O, 0, I, 1, etc.
  let code = ''
  
  for (let i = 0; i < 12; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length))
  }
  
  return code
}

/**
 * Format gift card code for display
 */
export function formatGiftCardCode(code: string): string {
  // Remove any existing dashes
  const cleaned = code.replace(/-/g, '').toUpperCase()
  
  // Add dashes every 4 characters
  return cleaned.match(/.{1,4}/g)?.join('-') || cleaned
}

/**
 * Validate gift card code format
 */
export function isValidGiftCardCodeFormat(code: string): boolean {
  const cleaned = code.replace(/-/g, '').toUpperCase()
  return /^[A-Z0-9]{12}$/.test(cleaned)
}

/**
 * Validate and get gift card by code
 */
export async function validateGiftCardCode(
  code: string,
  supabase: ReturnType<typeof createClient>
): Promise<{ valid: boolean; giftCard?: GiftCard; error?: string }> {
  try {
    // Clean the code (remove dashes, uppercase) but don't format it
    const cleanedCode = code.replace(/-/g, '').toUpperCase()
    
    // Check format
    if (!isValidGiftCardCodeFormat(cleanedCode)) {
      return { valid: false, error: 'Formato codice non valido' }
    }
    
    // Query the gift card with the cleaned code (no dashes)
    const { data: giftCard, error } = await supabase
      .from('gift_cards')
      .select('*')
      .eq('code', cleanedCode)
      .single()
    
    if (error || !giftCard) {
      return { valid: false, error: 'Codice gift card non trovato' }
    }
    
    // Check if expired
    if ((giftCard as any).expires_at && new Date((giftCard as any).expires_at) < new Date()) {
      return { valid: false, error: 'Gift card scaduta' }
    }
    
    // Check if used
    if ((giftCard as any).status === 'used' || (giftCard as any).remaining_balance <= 0) {
      return { valid: false, error: 'Gift card già utilizzata' }
    }
    
    // Check if cancelled
    if ((giftCard as any).status === 'cancelled') {
      return { valid: false, error: 'Gift card annullata' }
    }
    
    // Check if active
    if ((giftCard as any).status !== 'active') {
      return { valid: false, error: 'Gift card non attiva' }
    }
    
    return { valid: true, giftCard: giftCard as GiftCard }
  } catch (error) {
    return { valid: false, error: 'Errore nella validazione del codice' }
  }
}

const MAX_APPLY_ATTEMPTS = 3

/**
 * Apply gift card to a payment
 * Returns the discount amount in cents
 *
 * Con `requireFullCoverage` non scala nulla se il credito non copre tutto `amountToPay`.
 */
export async function applyGiftCard(
  code: string,
  amountToPay: number, // in cents: quota coperta dalla card, non il residuo pagato con altri metodi
  userId: string | null, // null per gli acquisti guest
  bookingId: string | null,
  supabase: ReturnType<typeof createClient>,
  options: { requireFullCoverage?: boolean } = {},
  attempt = 1
): Promise<{ success: boolean; discountAmount: number; remainingBalance: number; error?: string }> {
  try {
    // Validate the gift card
    const validation = await validateGiftCardCode(code, supabase)
    
    if (!validation.valid || !validation.giftCard) {
      return {
        success: false,
        discountAmount: 0,
        remainingBalance: 0,
        error: validation.error
      }
    }
    
    const giftCard = validation.giftCard
    
    // Calculate discount amount (can't be more than remaining balance or amount to pay)
    const discountAmount = Math.min(giftCard.remaining_balance, amountToPay)
    const newRemainingBalance = giftCard.remaining_balance - discountAmount
    
    if (options.requireFullCoverage && discountAmount < amountToPay) {
      return {
        success: false,
        discountAmount: 0,
        remainingBalance: giftCard.remaining_balance,
        error: 'Il credito della gift card non copre l\'intero importo'
      }
    }
    
    // Update gift card balance, solo se nel frattempo nessun altro pagamento l'ha modificato
    const { data: updatedRows, error: updateError } = await (supabase as any)
      .from('gift_cards')
      .update({
        remaining_balance: newRemainingBalance,
        status: newRemainingBalance === 0 ? 'used' : 'active',
        updated_at: new Date().toISOString()
      })
      .eq('id', (giftCard as any).id)
      .eq('remaining_balance', giftCard.remaining_balance)
      .select('id')
    
    if (!updateError && !updatedRows?.length && attempt < MAX_APPLY_ATTEMPTS) {
      return applyGiftCard(code, amountToPay, userId, bookingId, supabase, options, attempt + 1)
    }
    
    if (updateError || !updatedRows?.length) {
      return {
        success: false,
        discountAmount: 0,
        remainingBalance: giftCard.remaining_balance,
        error: 'Errore nell\'applicazione della gift card'
      }
    }
    
    // Record transaction
    const { error: transactionError } = await (supabase as any)
      .from('gift_card_transactions')
      .insert({
        gift_card_id: (giftCard as any).id,
        booking_id: bookingId,
        user_id: userId,
        amount_used: discountAmount,
        created_at: new Date().toISOString()
      })
    
    if (transactionError) {
      // Don't fail the whole operation if transaction recording fails
    }
    
    return {
      success: true,
      discountAmount,
      remainingBalance: newRemainingBalance
    }
  } catch (error) {
    return {
      success: false,
      discountAmount: 0,
      remainingBalance: 0,
      error: 'Errore nell\'applicazione della gift card'
    }
  }
}

/**
 * Get all gift cards for a user
 */
export async function getUserGiftCards(
  userId: string,
  supabase: ReturnType<typeof createClient>
): Promise<GiftCard[]> {
  try {
    const { data, error } = await supabase
      .from('gift_cards')
      .select('*')
      .or(`purchaser_user_id.eq.${userId},redeemed_by_user_id.eq.${userId}`)
      .order('created_at', { ascending: false })
    
    if (error) {
      return []
    }
    
    return data as GiftCard[]
  } catch (error) {
    return []
  }
}

/**
 * Format currency for display
 */
export function formatCurrency(amountInCents: number): string {
  return new Intl.NumberFormat('it-IT', {
    style: 'currency',
    currency: 'EUR'
  }).format(amountInCents / 100)
}


/**
 * Stato "effettivo" di una gift card.
 * Nel DB `expired` non viene mai scritto (la scadenza è solo `expires_at`) e non esiste
 * uno stato per le card parzialmente usate: qui si derivano entrambi.
 */
export type GiftCardEffectiveStatus =
  | 'active'
  | 'partial'
  | 'expiring'
  | 'used'
  | 'expired'
  | 'cancelled'

export const GIFT_CARD_EXPIRING_DAYS = 90

/**
 * Validità delle nuove gift card, in anni dalla data di acquisto.
 * Fino al 18 settembre 2026 era 2: le card già emesse conservano la loro
 * `expires_at` salvata nel DB, questa costante vale solo per le nuove.
 */
export const GIFT_CARD_VALIDITY_YEARS = 1

export function getGiftCardEffectiveStatus(
  giftCard: Pick<GiftCard, 'status' | 'remaining_balance' | 'amount' | 'expires_at'>,
  now: Date = new Date(),
  expiringDays: number = GIFT_CARD_EXPIRING_DAYS
): GiftCardEffectiveStatus {
  if (giftCard.status === 'cancelled') return 'cancelled'
  if (giftCard.status === 'used' || giftCard.remaining_balance <= 0) return 'used'

  if (giftCard.expires_at) {
    const expiresAt = new Date(giftCard.expires_at)
    if (expiresAt < now) return 'expired'
    const threshold = new Date(now.getTime() + expiringDays * 24 * 60 * 60 * 1000)
    if (expiresAt <= threshold) return 'expiring'
  }

  if (giftCard.remaining_balance < giftCard.amount) return 'partial'
  return 'active'
}
