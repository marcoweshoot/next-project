import { NextRequest, NextResponse } from 'next/server'
import { createAdminSupabase } from '@/lib/supabase/admin'
import { validateGiftCardCode } from '@/lib/giftCards'
import { giftCardLookup } from '@/lib/rateLimit'

// Aperta anche agli ospiti (checkout senza account): chi ha il codice ne vede il saldo.
// I codici non sono elencabili, perché la lettura passa solo da qui con la service role.
export async function POST(request: NextRequest) {
  try {
    const limited = await giftCardLookup.check(request)
    if (limited) return limited

    const { code } = await request.json()
    
    if (!code) {
      return NextResponse.json(
        { valid: false, error: 'Codice gift card richiesto' },
        { status: 400 }
      )
    }
    
    const result = await validateGiftCardCode(String(code), createAdminSupabase() as any)
    
    if (!result.valid) {
      giftCardLookup.recordFailure(request)
      return NextResponse.json(
        { valid: false, error: result.error },
        { status: 400 }
      )
    }
    
    return NextResponse.json({
      valid: true,
      giftCard: {
        code: result.giftCard!.code,
        remaining_balance: result.giftCard!.remaining_balance,
        expires_at: result.giftCard!.expires_at,
      }
    })
  } catch (error) {
    console.error('Error validating gift card:', error)
    return NextResponse.json(
      { valid: false, error: 'Errore nella validazione del codice' },
      { status: 500 }
    )
  }
}
