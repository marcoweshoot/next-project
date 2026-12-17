import { NextRequest, NextResponse } from 'next/server'
import { createServerClientSupabase } from '@/lib/supabase/server'
import { createAdminSupabase } from '@/lib/supabase/admin'
import { validateGiftCardCode } from '@/lib/giftCards'
import { giftCardLookup } from '@/lib/rateLimit'

// Associa la gift card all'utente della sessione. Dopo la registrazione la sessione
// esiste già nei cookie (signUp la restituisce quando la conferma email è disattivata);
// senza sessione la card si riscatta dalla dashboard al primo accesso.
export async function POST(request: NextRequest) {
  try {
    const supabase = await createServerClientSupabase()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json(
        { success: false, error: 'Non autenticato' },
        { status: 401 }
      )
    }

    const limited = await giftCardLookup.check(request)
    if (limited) return limited

    const { giftCardCode } = await request.json()
    
    if (!giftCardCode) {
      return NextResponse.json(
        { success: false, error: 'Codice gift card richiesto' },
        { status: 400 }
      )
    }
    
    const admin = createAdminSupabase()
    const { valid, giftCard, error } = await validateGiftCardCode(String(giftCardCode), admin as any)
    
    if (!valid || !giftCard) {
      giftCardLookup.recordFailure(request)
      return NextResponse.json(
        { success: false, error },
        { status: 400 }
      )
    }
    
    if (giftCard.redeemed_by_user_id === user.id) {
      return NextResponse.json({ success: true })
    }
    
    // Il filtro su redeemed_by_user_id impedisce a due richieste simultanee di riscattarla entrambe
    const { data: updatedRows, error: updateError } = await admin
      .from('gift_cards')
      .update({
        redeemed_by_user_id: user.id,
        updated_at: new Date().toISOString()
      })
      .eq('id', giftCard.id)
      .is('redeemed_by_user_id', null)
      .select('id')
    
    if (updateError) {
      console.error('Error associating gift card:', updateError)
      return NextResponse.json(
        { success: false, error: 'Errore nell\'associazione della gift card' },
        { status: 500 }
      )
    }
    
    if (!updatedRows?.length) {
      return NextResponse.json(
        { success: false, error: 'Gift card già riscattata da un altro utente' },
        { status: 400 }
      )
    }
    
    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Error in gift card association:', error)
    return NextResponse.json(
      { success: false, error: 'Errore nell\'associazione della gift card' },
      { status: 500 }
    )
  }
}
