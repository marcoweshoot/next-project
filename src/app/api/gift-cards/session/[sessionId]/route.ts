import { NextRequest, NextResponse } from 'next/server';
import { createAdminSupabase } from '@/lib/supabase/admin';
import { stripe } from '@/lib/stripe';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  try {
    const { sessionId } = await params;

    if (!sessionId) {
      return NextResponse.json(
        { error: 'Session ID is required' },
        { status: 400 }
      );
    }

    // Get session details from Stripe
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    
    if (!session || session.metadata?.type !== 'gift_card') {
      return NextResponse.json(
        { error: 'Invalid session or not a gift card purchase' },
        { status: 404 }
      );
    }

    // Chi acquista può non avere un account: l'autorizzazione è l'ID della sessione Stripe,
    // che conosce solo chi ha pagato. Si legge quindi con la service role.
    const { data: giftCard, error } = await createAdminSupabase()
      .from('gift_cards')
      .select('amount, code, status, created_at, expires_at')
      .eq('stripe_session_id', sessionId)
      .single();

    if (error || !giftCard) {
      return NextResponse.json(
        { error: 'Gift card not found' },
        { status: 404 }
      );
    }

    // Format the response
    const giftCardData = {
      amount: giftCard.amount / 100, // Convert from cents
      code: giftCard.code,
      status: giftCard.status,
      created_at: giftCard.created_at,
      expires_at: giftCard.expires_at,
    };

    return NextResponse.json({
      success: true,
      giftCard: giftCardData
    });

  } catch (error) {
    console.error('Error fetching gift card data:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
