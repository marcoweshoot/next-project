-- Prenotazioni con piu' partecipanti il cui totale potrebbe essere stato alterato
-- dal cambio sessione (il vecchio codice non moltiplicava il prezzo per `quantity`).
--
-- SOLA LETTURA: un'unica SELECT, non modifica dati. Non estrae dati personali.
--
-- Il cambio sessione non lascia traccia sul DB, quindi il risultato e' una lista di
-- candidati da controllare a mano (Stripe + prezzo Strapi), non un elenco certo.
--
-- Prezzo a persona di riferimento, per sessione:
--   * prezzi_strapi: estratti da public/snapshots il 2026-12-17 (prezzo attuale, in euro);
--   * prenotazioni da 1 persona sulla stessa sessione (prezzo al momento dell'acquisto).
--
-- Esiti:
--   1_PROBABILE         il totale e' esattamente il prezzo di UNA persona
--   2_DA_CONTROLLARE    il totale non corrisponde a nessun prezzo noto x quantity,
--                       oppure il versato supera il totale
--   3_SENZA_RIFERIMENTO nessun prezzo noto per la sessione: confrontare con Strapi
-- Le prenotazioni coerenti e quelle annullate/rimborsate sono escluse.

WITH prezzi_strapi (session_id, prezzo_euro) AS (
  VALUES
    ('2', 1699), ('3', 1699), ('4', 399), ('5', 699), ('6', 1699), ('7', 799),
    ('8', 399), ('9', 499), ('10', 399), ('11', 129), ('15', 1399), ('16', 1659),
    ('17', 1999), ('18', 1999), ('19', 1799), ('21', 1999), ('22', 1699), ('24', 1499),
    ('25', 1849), ('26', 1699), ('27', 3599), ('28', 1999), ('30', 399), ('31', 399),
    ('32', 399), ('33', 399), ('34', 399), ('35', 369), ('36', 369), ('37', 299),
    ('38', 299), ('39', 299), ('40', 299), ('41', 299), ('43', 1699), ('44', 399),
    ('45', 399), ('46', 399), ('47', 299), ('48', 299), ('49', 299), ('53', 489),
    ('54', 659), ('55', 129), ('56', 129), ('58', 1299), ('59', 1799), ('61', 1999),
    ('62', 1699), ('63', 1090), ('64', 2099), ('65', 599), ('66', 1499), ('67', 1399),
    ('68', 1299), ('70', 2099), ('71', 1499), ('72', 1499), ('73', 2699), ('75', 699),
    ('76', 799), ('77', 1399), ('78', 1699), ('79', 349), ('81', 349), ('82', 349),
    ('83', 349), ('84', 2099), ('88', 1799), ('89', 2099), ('91', 849), ('92', 849),
    ('93', 1699), ('94', 2499), ('95', 349), ('96', 349), ('97', 1649), ('98', 2615),
    ('99', 2390), ('100', 5730), ('101', 1949), ('102', 349), ('103', 349), ('104', 849),
    ('105', 849), ('106', 2390), ('107', 2260), ('108', 2290), ('111', 2290), ('112', 2260),
    ('113', 1399), ('114', 349), ('115', 349), ('116', 2615), ('117', 2580), ('118', 2580),
    ('119', 1870), ('120', 2950), ('121', 2875), ('122', 2540), ('123', 379), ('124', 349),
    ('125', 349), ('126', 2230), ('127', 2230), ('128', 1699), ('129', 379), ('130', 2230),
    ('132', 2250), ('133', 2780), ('134', 2549), ('135', 2899), ('136', 890), ('137', 2799),
    ('139', 399), ('140', 699), ('142', 2580), ('143', 2875), ('144', 2875), ('145', 2875),
    ('146', 349), ('147', 349), ('148', 399), ('149', 599), ('150', 2799), ('151', 2260),
    ('152', 2299), ('153', 379), ('154', 379), ('156', 349), ('157', 349), ('158', 2580),
    ('159', 349), ('160', 3999), ('163', 4760), ('164', 700), ('165', 2250), ('166', 2250),
    ('167', 379), ('168', 349), ('169', 379), ('170', 2580), ('171', 2580), ('172', 2549),
    ('173', 349), ('174', 2875), ('175', 349), ('176', 4760), ('177', 1599), ('178', 349),
    ('179', 69), ('180', 69), ('181', 129), ('182', 329), ('183', 69), ('184', 129),
    ('185', 69), ('186', 2399), ('187', 2399), ('189', 2199), ('190', 2199), ('191', 899),
    ('194', 69), ('195', 69), ('196', 69), ('197', 1899), ('198', 349), ('200', 349),
    ('201', 349), ('202', 379), ('203', 790), ('204', 2590), ('205', 69), ('206', 69),
    ('207', 69), ('208', 2499), ('209', 2199), ('210', 1799), ('211', 129), ('212', 349),
    ('213', 129), ('214', 129), ('219', 69), ('220', 69), ('221', 69), ('222', 69),
    ('223', 69), ('224', 349), ('225', 349), ('226', 2299), ('227', 349), ('228', 69),
    ('229', 349), ('230', 379), ('231', 349), ('232', 69), ('233', 349), ('234', 1999),
    ('235', 69), ('236', 349), ('237', 2399), ('238', 349), ('239', 899), ('240', 69),
    ('241', 69), ('242', 69), ('243', 349), ('244', 69), ('245', 349), ('246', 2290),
    ('247', 349), ('248', 790), ('249', 2299), ('250', 129), ('251', 69), ('252', 2490),
    ('253', 69), ('254', 349), ('255', 129), ('256', 129), ('257', 349), ('258', 69),
    ('259', 349), ('260', 349), ('261', 379), ('262', 2399), ('263', 899), ('264', 69),
    ('265', 349), ('266', 379), ('267', 2199), ('268', 69), ('269', 69), ('270', 69),
    ('271', 349), ('272', 349), ('273', 1399), ('274', 69), ('275', 69), ('276', 69),
    ('277', 69), ('278', 899), ('279', 2399), ('280', 2590), ('281', 899), ('282', 1999),
    ('283', 129), ('284', 69), ('285', 69), ('286', 69), ('287', 129), ('288', 69),
    ('289', 69), ('290', 69)
),
prezzi AS (
  SELECT session_id, CAST(ROUND(prezzo_euro * 100) AS INTEGER) AS unitario
  FROM prezzi_strapi
  UNION
  SELECT CAST(session_id AS TEXT), CAST(total_amount AS INTEGER)
  FROM bookings
  WHERE COALESCE(quantity, 1) = 1 AND total_amount > 0
),
confronto AS (
  SELECT
    b.*,
    EXISTS (SELECT 1 FROM prezzi p WHERE p.session_id = CAST(b.session_id AS TEXT)) AS ha_prezzo,
    EXISTS (SELECT 1 FROM prezzi p WHERE p.session_id = CAST(b.session_id AS TEXT)
              AND p.unitario * b.quantity = b.total_amount) AS totale_ok,
    EXISTS (SELECT 1 FROM prezzi p WHERE p.session_id = CAST(b.session_id AS TEXT)
              AND p.unitario = b.total_amount) AS totale_una_persona
  FROM bookings b
  WHERE b.quantity > 1
    AND b.status NOT IN ('cancelled', 'refunded')
),
classificate AS (
  SELECT
    c.*,
    CASE
      WHEN totale_una_persona AND NOT totale_ok THEN '1_PROBABILE'
      WHEN ha_prezzo AND NOT totale_ok THEN '2_DA_CONTROLLARE'
      WHEN COALESCE(amount_paid, 0) > total_amount THEN '2_DA_CONTROLLARE'
      WHEN NOT ha_prezzo THEN '3_SENZA_RIFERIMENTO'
    END AS esito
  FROM confronto c
)
SELECT
  esito,
  id,
  tour_title,
  session_id,
  session_date,
  status,
  quantity,
  total_amount / 100.0 AS totale_euro,
  deposit_amount / 100.0 AS acconto_euro,
  COALESCE(amount_paid, 0) / 100.0 AS versato_euro,
  -- Solo per 1_PROBABILE: totale atteso e quota mai richiesta al cliente
  CASE WHEN esito = '1_PROBABILE' THEN total_amount * quantity / 100.0 END AS totale_atteso_euro,
  CASE WHEN esito = '1_PROBABILE' THEN total_amount * (quantity - 1) / 100.0 END AS ammanco_totale_euro,
  created_at,
  updated_at
FROM classificate
WHERE esito IS NOT NULL
ORDER BY esito, session_date;
