-- Gli utenti leggono le proprie prenotazioni ma non le scrivono più.
--
-- Il saldo da pagare si calcola da bookings.total_amount - amount_paid: con le
-- policy INSERT/UPDATE per utente, chiunque fosse autenticato poteva cambiare
-- quegli importi (o lo status) con la chiave anon.
--
-- PRIMA DI APPLICARE
--   1. In produzione deve esserci la versione di src/app/api/zero-payment/route.ts
--      che scrive con la service role. Quella precedente scrive con il client
--      utente: le prenotazioni coperte interamente da gift card fallirebbero.
--   2. Eseguire supabase/check-bookings-write-access.sql e conservare il risultato.
-- DOPO
--   Rieseguire lo stesso file: nessuna riga su bookings deve dire "DA CHIUDERE".
--
-- Tutte le altre scritture dell'app (webhook Stripe, claim guest, dashboard
-- layout, admin, delete-account) usano la service role e non sono toccate.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.bookings ENABLE ROW LEVEL SECURITY;

-- I nomi "own" e "their own" sono convissuti (vedi cleanup-duplicate-rls-policies.sql)
DROP POLICY IF EXISTS "Users can insert own bookings" ON public.bookings;
DROP POLICY IF EXISTS "Users can insert their own bookings" ON public.bookings;
DROP POLICY IF EXISTS "Users can update own bookings" ON public.bookings;
DROP POLICY IF EXISTS "Users can update their own bookings" ON public.bookings;

-- La versione di update-rls-for-anonymous-users.sql mostra agli utenti anonimi
-- le prenotazioni di tutti: si ricrea limitata alle proprie righe.
DROP POLICY IF EXISTS "Users can view own bookings" ON public.bookings;
DROP POLICY IF EXISTS "Users can view their own bookings" ON public.bookings;

CREATE POLICY "Users can view their own bookings" ON public.bookings
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- La REVOKE vale qualunque sia il nome delle policy, comprese quelle ricreate
-- in futuro rilanciando i vecchi script.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.bookings FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.bookings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.bookings TO service_role;

-- Se qualcosa resta aperto, la migrazione si annulla per intero.
DO $$
DECLARE
  r text;
  leftover text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF has_table_privilege(r, 'public.bookings', 'INSERT, UPDATE, DELETE, TRUNCATE')
       OR has_any_column_privilege(r, 'public.bookings', 'INSERT, UPDATE') THEN
      RAISE EXCEPTION 'Il ruolo % può ancora scrivere su public.bookings', r;
    END IF;
  END LOOP;

  IF NOT (has_table_privilege('service_role', 'public.bookings', 'INSERT')
          AND has_table_privilege('service_role', 'public.bookings', 'UPDATE')) THEN
    RAISE EXCEPTION 'service_role non può più scrivere su public.bookings';
  END IF;

  SELECT string_agg(policyname, ', ') INTO leftover
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'bookings'
    AND concat(qual, with_check) LIKE '%is_anonymous%';
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'Policy che aprono bookings agli utenti anonimi: %', leftover;
  END IF;
END $$;

COMMIT;

-- Ripristino d'emergenza (riapre la falla):
--   GRANT INSERT, UPDATE ON public.bookings TO authenticated;
--   CREATE POLICY "Users can insert their own bookings" ON public.bookings
--     FOR INSERT TO authenticated WITH CHECK ((SELECT auth.uid()) = user_id);
--   CREATE POLICY "Users can update their own bookings" ON public.bookings
--     FOR UPDATE TO authenticated USING ((SELECT auth.uid()) = user_id)
--     WITH CHECK ((SELECT auth.uid()) = user_id);
