-- I codici delle gift card non si possono più elencare con la chiave anon.
--
-- La policy "Anyone can view gift card by valid code" (0002) non filtra per codice:
-- mostra a chiunque tutte le card attive, con codice e saldo.
--
-- ORDINE DI PUBBLICAZIONE
--   1. Eseguire supabase/check-gift-cards-read-access.sql e conservare il risultato.
--   2. Pubblicare il codice in cui leggono con la service role:
--        - src/app/api/gift-cards/validate, associate e session/[sessionId]
--        - src/app/api/stripe/create-checkout-session (messa in sicurezza del checkout)
--      Se uno dei due manca, applicando questa migrazione i codici validi risultano
--      "non trovati" e chi paga con una gift card resta bloccato.
--   3. Provare sul sito pubblicato un codice valido nel checkout, fino alla pagina Stripe.
--   4. Applicare questa migrazione.
--   5. Rieseguire la query di controllo: nessuna riga deve dire "DA CHIUDERE".
--   6. Ripetere la prova del punto 3 e aprire /dashboard/gift-cards con un utente
--      che ha riscattato una card.
--
-- Non rieseguire dopo questa migrazione supabase/migrations/0002 a mano: ricrea la policy.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.gift_cards ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anyone can view gift card by valid code" ON public.gift_cards;

-- Chi ha acquistato o riscattato una card la vede in dashboard. In produzione potrebbe
-- mancare la policy sulle card riscattate, oggi visibili solo grazie a quella appena
-- tolta: si ricrea in un'unica versione.
DROP POLICY IF EXISTS "Users can view purchased gift cards" ON public.gift_cards;
DROP POLICY IF EXISTS "Users can view redeemed gift cards" ON public.gift_cards;
DROP POLICY IF EXISTS "Users can view their purchased or redeemed gift cards" ON public.gift_cards;

CREATE POLICY "Users can view their purchased or redeemed gift cards" ON public.gift_cards
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) IN (purchaser_user_id, redeemed_by_user_id));

-- La REVOKE vale qualunque sia il nome delle policy rimaste. Gli utenti non scrivono
-- mai sulle card: lo fanno solo le route server con la service role.
REVOKE ALL ON public.gift_cards FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.gift_cards FROM authenticated;

GRANT SELECT ON public.gift_cards TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.gift_cards TO service_role;

-- Se qualcosa resta aperto, la migrazione si annulla per intero.
DO $$
DECLARE
  leftover text;
BEGIN
  IF has_any_column_privilege('anon', 'public.gift_cards', 'SELECT, INSERT, UPDATE') THEN
    RAISE EXCEPTION 'anon può ancora accedere a public.gift_cards';
  END IF;

  -- Un account si crea liberamente: anche per authenticated ogni policy deve
  -- dipendere dall'utente.
  SELECT string_agg(policyname, ', ') INTO leftover
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'gift_cards'
    AND permissive = 'PERMISSIVE'
    AND cmd IN ('SELECT', 'ALL')
    AND roles && ARRAY['public', 'authenticated']::name[]
    AND qual NOT LIKE '%uid()%'
    AND qual NOT LIKE '%service_role%';
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'Policy che mostrano le gift card a tutti gli utenti: %', leftover;
  END IF;
END $$;

COMMIT;

-- Ripristino d'emergenza (riapre la falla):
--   GRANT SELECT ON public.gift_cards TO anon;
--   CREATE POLICY "Anyone can view gift card by valid code" ON public.gift_cards
--     FOR SELECT USING (code IS NOT NULL AND status = 'active'
--                       AND (expires_at IS NULL OR expires_at > NOW()));
