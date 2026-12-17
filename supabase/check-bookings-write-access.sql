-- Chi può scrivere su prenotazioni, gift card e ruoli con la chiave anon?
-- Sola lettura: da eseguire nel SQL Editor prima e dopo
-- migrations/0005_lock_bookings_user_writes.sql.
--
-- Esito:
--   DA CHIUDERE    un utente può scrivere sulla tabella
--   DA CONTROLLARE accesso possibile, va letto il dettaglio
--   ok / info      nessuna azione

WITH tabelle AS (
  SELECT c.oid, c.relname::text AS tabella, c.relrowsecurity AS rls
  FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relname IN ('bookings', 'gift_cards', 'gift_card_transactions', 'user_roles')
),
ruoli(ruolo) AS (VALUES ('anon'), ('authenticated'), ('service_role')),
permessi AS (
  SELECT t.tabella, t.rls, r.ruolo, p.cmd,
         CASE WHEN p.cmd = 'DELETE'
              THEN has_table_privilege(r.ruolo, t.oid, p.cmd)
              ELSE has_any_column_privilege(r.ruolo, t.oid, p.cmd) END AS concesso
  FROM tabelle t CROSS JOIN ruoli r
  CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) p(cmd)
),
policy AS (
  SELECT p.tablename::text AS tabella, p.policyname::text AS nome, p.cmd, p.roles,
         p.permissive, p.qual, p.with_check,
         concat(p.qual, p.with_check) LIKE '%service_role%' AS solo_service_role
  FROM pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename IN (SELECT tabella FROM tabelle)
)

-- 1. Comandi realmente possibili: serve il permesso E (RLS spenta o una policy)
SELECT 1 AS n, 'accesso' AS sezione, g.tabella,
       g.ruolo || ': ' || g.cmd AS oggetto,
       CASE
         WHEN NOT g.concesso THEN 'permesso assente'
         WHEN NOT g.rls THEN 'RLS DISATTIVATA'
         ELSE coalesce('policy: ' || pol.nomi, 'permesso presente, nessuna policy lo apre')
       END AS dettaglio,
       CASE
         WHEN g.concesso AND (NOT g.rls OR pol.nomi IS NOT NULL) THEN
           CASE WHEN g.cmd = 'SELECT' THEN 'info'
                WHEN g.tabella = 'user_roles' THEN 'DA CONTROLLARE'
                ELSE 'DA CHIUDERE' END
         ELSE 'ok'
       END AS esito
FROM permessi g
LEFT JOIN LATERAL (
  SELECT string_agg(p.nome, ' | ' ORDER BY p.nome) AS nomi
  FROM policy p
  WHERE p.tabella = g.tabella
    AND p.cmd IN (g.cmd, 'ALL')
    AND p.permissive = 'PERMISSIVE'
    AND NOT p.solo_service_role
    AND p.roles && ARRAY['public', g.ruolo]::name[]
) pol ON true
WHERE g.ruolo <> 'service_role'

UNION ALL
-- 2. Testo completo delle policy
SELECT 2, 'policy', p.tabella, p.nome,
       format('%s per %s | USING %s | CHECK %s', p.cmd, p.roles::text,
              coalesce(p.qual, '-'), coalesce(p.with_check, '-')),
       CASE WHEN concat(p.qual, p.with_check) LIKE '%is_anonymous%' THEN 'DA CHIUDERE'
            -- chiunque abbia la chiave anon può elencare i codici spendibili
            WHEN p.tabella = 'gift_cards' AND p.cmd IN ('SELECT', 'ALL')
                 AND NOT p.solo_service_role AND p.qual NOT LIKE '%uid()%' THEN 'DA CONTROLLARE'
            ELSE 'info' END
FROM policy p

UNION ALL
-- 3. La service role deve continuare a scrivere
SELECT 3, 'service role', g.tabella, g.cmd,
       CASE WHEN g.concesso THEN 'permesso presente' ELSE 'PERMESSO ASSENTE' END,
       CASE WHEN g.concesso THEN 'ok' ELSE 'DA CONTROLLARE' END
FROM permessi g
WHERE g.ruolo = 'service_role' AND g.cmd <> 'DELETE'

UNION ALL
-- 4. Viste sulle tabelle: senza security_invoker aggirano la RLS
SELECT DISTINCT 4, 'vista', t.tabella, v.oid::regclass::text,
       format('opzioni %s | anon/authenticated possono scrivere: %s',
              coalesce(v.reloptions::text, '-'), s.scrivibile),
       CASE WHEN s.scrivibile
             AND NOT (coalesce(v.reloptions, '{}') && ARRAY['security_invoker=true', 'security_invoker=on'])
            THEN 'DA CONTROLLARE' ELSE 'info' END
FROM tabelle t
JOIN pg_depend d ON d.refobjid = t.oid AND d.classid = 'pg_rewrite'::regclass
JOIN pg_rewrite w ON w.oid = d.objid
JOIN pg_class v ON v.oid = w.ev_class AND v.relkind = 'v'
CROSS JOIN LATERAL (
  SELECT has_any_column_privilege('anon', v.oid, 'INSERT, UPDATE')
      OR has_any_column_privilege('authenticated', v.oid, 'INSERT, UPDATE') AS scrivibile
) s

UNION ALL
-- 5. Funzioni SECURITY DEFINER che nominano le tabelle e che un utente può chiamare
SELECT 5, 'funzione', t.tabella, f.oid::regprocedure::text,
       'SECURITY DEFINER eseguibile da anon/authenticated', 'DA CONTROLLARE'
FROM pg_proc f
JOIN tabelle t ON f.prosrc ~* ('\m' || t.tabella || '\M')
WHERE f.pronamespace = 'public'::regnamespace
  AND f.prosecdef
  AND (has_function_privilege('anon', f.oid, 'EXECUTE')
       OR has_function_privilege('authenticated', f.oid, 'EXECUTE'))

UNION ALL
-- 6. Prenotazioni segnate come pagate ma senza pagamento Stripe né gift card.
--    Possono essere bonifici o inserimenti manuali: il numero da solo non prova abusi.
SELECT 6, 'dati', 'bookings', 'pagate senza Stripe né gift card: ' || b.status,
       format('%s righe, ultima %s', count(*), max(b.created_at)::date), 'DA CONTROLLARE'
FROM public.bookings b
WHERE b.status IN ('deposit_paid', 'fully_paid')
  AND nullif(to_jsonb(b) ->> 'stripe_payment_intent_id', '') IS NULL
  AND nullif(to_jsonb(b) ->> 'stripe_checkout_session_id', '') IS NULL
  AND nullif(to_jsonb(b) ->> 'gift_card_code', '') IS NULL
GROUP BY b.status

ORDER BY 1, 3, 4;
