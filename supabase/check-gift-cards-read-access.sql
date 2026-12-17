-- Chi può leggere i codici delle gift card con la chiave anon?
-- Sola lettura: da eseguire nel SQL Editor prima e dopo
-- migrations/0006_lock_gift_cards_reads.sql. Non mostra codici né dati dei clienti.
--
-- Esito:
--   DA CHIUDERE    chiunque può elencare le card
--   DA CONTROLLARE va letto il dettaglio
--   ok / info      nessuna azione

WITH card AS (
  SELECT oid, relrowsecurity AS rls
  FROM pg_class
  WHERE oid = 'public.gift_cards'::regclass
),
policy AS (
  SELECT policyname::text AS nome, cmd, roles, permissive, qual, with_check,
         cmd IN ('SELECT', 'ALL') AND permissive = 'PERMISSIVE'
           AND qual NOT LIKE '%uid()%' AND qual NOT LIKE '%service_role%' AS aperta
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'gift_cards'
)

-- 1. Lettura realmente possibile: serve il permesso E (RLS spenta o una policy aperta)
SELECT 1 AS n, 'lettura' AS sezione, r.ruolo AS oggetto,
       CASE
         WHEN NOT p.concesso THEN 'permesso assente'
         WHEN NOT card.rls THEN 'RLS DISATTIVATA'
         ELSE coalesce('vede le card di tutti con: ' || a.nomi, 'nessuna policy mostra le card altrui')
       END AS dettaglio,
       CASE WHEN p.concesso AND (NOT card.rls OR a.nomi IS NOT NULL)
            THEN 'DA CHIUDERE' ELSE 'ok' END AS esito
FROM card
CROSS JOIN (VALUES ('anon'), ('authenticated')) r(ruolo)
CROSS JOIN LATERAL (
  SELECT has_any_column_privilege(r.ruolo, card.oid, 'SELECT') AS concesso
) p
LEFT JOIN LATERAL (
  SELECT string_agg(nome, ' | ' ORDER BY nome) AS nomi
  FROM policy
  WHERE aperta AND roles && ARRAY['public', r.ruolo]::name[]
) a ON true

UNION ALL
-- 2. Testo completo delle policy
SELECT 2, 'policy', nome,
       format('%s per %s (%s) | USING %s | CHECK %s', cmd, roles::text, permissive,
              coalesce(qual, '-'), coalesce(with_check, '-')),
       CASE WHEN aperta THEN 'DA CHIUDERE' ELSE 'info' END
FROM policy

UNION ALL
-- 3. Chi ha riscattato una card deve continuare a vederla in dashboard
SELECT 3, 'proprie card', c.colonna,
       CASE WHEN c.coperta THEN 'visibile all''interessato' ELSE 'nessuna policy dedicata' END,
       CASE WHEN c.coperta THEN 'ok' ELSE 'DA CONTROLLARE' END
FROM (
  SELECT colonna,
         EXISTS (SELECT 1 FROM policy
                 WHERE cmd IN ('SELECT', 'ALL')
                   AND qual LIKE '%uid()%' AND qual LIKE '%' || colonna || '%') AS coperta
  FROM (VALUES ('purchaser_user_id'), ('redeemed_by_user_id')) v(colonna)
) c

UNION ALL
-- 4. Le route server devono continuare a leggere e scrivere
SELECT 4, 'service role', cmd,
       CASE WHEN concesso THEN 'permesso presente' ELSE 'PERMESSO ASSENTE' END,
       CASE WHEN concesso THEN 'ok' ELSE 'DA CONTROLLARE' END
FROM (
  SELECT cmd, has_table_privilege('service_role', card.oid, cmd) AS concesso
  FROM card CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE')) v(cmd)
) s

UNION ALL
-- 5. Viste sulla tabella: senza security_invoker aggirano la RLS
SELECT DISTINCT 5, 'vista', v.oid::regclass::text,
       format('opzioni %s', coalesce(v.reloptions::text, '-')),
       CASE WHEN has_any_column_privilege('anon', v.oid, 'SELECT')
              OR has_any_column_privilege('authenticated', v.oid, 'SELECT')
            THEN 'DA CONTROLLARE' ELSE 'ok' END
FROM card
JOIN pg_depend d ON d.refobjid = card.oid AND d.classid = 'pg_rewrite'::regclass
JOIN pg_rewrite w ON w.oid = d.objid
JOIN pg_class v ON v.oid = w.ev_class AND v.relkind IN ('v', 'm')

UNION ALL
-- 6. Quante card sono esposte finché la policy resta aperta
SELECT 6, 'dati', 'card attive e non scadute',
       format('%s card, saldo totale %s euro', count(*), round(coalesce(sum(remaining_balance), 0) / 100.0, 2)),
       'info'
FROM public.gift_cards
WHERE status = 'active' AND (expires_at IS NULL OR expires_at > now())

ORDER BY 1, 3;
