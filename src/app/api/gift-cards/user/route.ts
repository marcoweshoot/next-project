import { NextRequest, NextResponse } from 'next/server'
import { createServerClientSupabase } from '@/lib/supabase/server'
import { getUserGiftCards } from '@/lib/giftCards'

export async function GET(request: NextRequest) {
  try {
    // Use server client that can read cookies
    const supabase = await createServerClientSupabase()
    
    // Get authenticated user
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    
    if (authError || !user) {
      return NextResponse.json(
        { error: 'Non autenticato' },
        { status: 401 }
      )
    }
    
    // Get user's gift cards
    const giftCards = await getUserGiftCards(user.id, supabase as any)
    
    // Solo i campi mostrati in dashboard: chi ha riscattato la card non deve ricevere
    // i riferimenti Stripe e l'id di chi l'ha acquistata.
    return NextResponse.json({
      giftCards: giftCards.map(({ id, code, amount, remaining_balance, status, created_at, expires_at }) => ({
        id, code, amount, remaining_balance, status, created_at, expires_at
      }))
    })
  } catch (error) {
    console.error('Error fetching user gift cards:', error)
    return NextResponse.json(
      { error: 'Errore nel recupero delle gift card' },
      { status: 500 }
    )
  }
}

