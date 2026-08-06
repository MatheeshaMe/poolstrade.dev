-- ---------------------------------------------------------------------------
-- Derived analytics over the Envio-written tables.
--
-- Everything here reads `"Swap"` and `"Token"`, which the indexer owns. Nothing
-- here writes to an indexer table, so a re-sync never has to care about it —
-- but a re-sync (`envio dev -r`) DOES drop the schema, which takes these views
-- with it. `tools/analytics.mjs apply` is idempotent and re-creates them; run
-- it after any reset.
--
-- Why views and not indexer entities: every input is already persisted on the
-- Swap row (origin, amountUSD, amountToken, isBuy, priceUSD, timestamp). Adding
-- entities would mean re-indexing 24.8M events for numbers we can already
-- derive, so the derivation lives here instead.
-- ---------------------------------------------------------------------------

-- Supporting indexes -------------------------------------------------------
-- The window view scans one rolling day of swaps (~227k rows) grouped by token;
-- the PnL view groups all-time swaps (~1.0M rows) by (origin, token). Neither
-- composite exists from the indexer, which only ships single-column indexes.

CREATE INDEX IF NOT EXISTS swap_token_ts_idx
  ON "Swap" (token_id, "timestamp" DESC);

CREATE INDEX IF NOT EXISTS swap_origin_token_idx
  ON "Swap" (origin, token_id);

-- ---------------------------------------------------------------------------
-- token_window_stats
--
-- The bug this fixes: the dashboard's "Volume" column showed `Token.volumeUSD`,
-- which is all-time cumulative, next to a "Mult" column that is all-time price
-- multiple. Users read those against DexScreener's 6H panel and concluded the
-- numbers were broken. They were not — they answered a different question.
-- These are the windowed answers.
--
-- `now()` is evaluated once per REFRESH, so every window is relative to the
-- refresh instant.
-- ---------------------------------------------------------------------------

DROP MATERIALIZED VIEW IF EXISTS token_window_stats CASCADE;

CREATE MATERIALIZED VIEW token_window_stats AS
WITH bounds AS (
  SELECT extract(epoch FROM now())::numeric AS n
),
recent AS (
  SELECT s.token_id, s."amountUSD", s."amountToken", s."isBuy",
         s.origin, s."timestamp", s."priceUSD"
  FROM "Swap" s, bounds b
  WHERE s."timestamp" > b.n - 86400
)
SELECT
  r.token_id                                                        AS id,
  r.token_id                                                        AS token_id,

  -- 5 minutes
  COALESCE(sum(r."amountUSD")   FILTER (WHERE r."timestamp" > b.n - 300), 0)    AS "volume5m",
  COALESCE(count(*)             FILTER (WHERE r."timestamp" > b.n - 300), 0)    AS "txns5m",

  -- 1 hour
  COALESCE(sum(r."amountUSD")   FILTER (WHERE r."timestamp" > b.n - 3600), 0)   AS "volume1h",
  COALESCE(count(*)             FILTER (WHERE r."timestamp" > b.n - 3600), 0)   AS "txns1h",
  COALESCE(count(*)             FILTER (WHERE r."timestamp" > b.n - 3600 AND r."isBuy"), 0)         AS "buys1h",
  COALESCE(count(*)             FILTER (WHERE r."timestamp" > b.n - 3600 AND NOT r."isBuy"), 0)     AS "sells1h",
  COALESCE(count(DISTINCT r.origin) FILTER (WHERE r."timestamp" > b.n - 3600), 0)                   AS "traders1h",

  -- 6 hours  (the window DexScreener's stat panel defaults to)
  COALESCE(sum(r."amountUSD")   FILTER (WHERE r."timestamp" > b.n - 21600), 0)  AS "volume6h",
  COALESCE(sum(r."amountUSD")   FILTER (WHERE r."timestamp" > b.n - 21600 AND r."isBuy"), 0)        AS "buyVolume6h",
  COALESCE(sum(r."amountUSD")   FILTER (WHERE r."timestamp" > b.n - 21600 AND NOT r."isBuy"), 0)    AS "sellVolume6h",
  COALESCE(count(*)             FILTER (WHERE r."timestamp" > b.n - 21600), 0)  AS "txns6h",
  COALESCE(count(*)             FILTER (WHERE r."timestamp" > b.n - 21600 AND r."isBuy"), 0)        AS "buys6h",
  COALESCE(count(*)             FILTER (WHERE r."timestamp" > b.n - 21600 AND NOT r."isBuy"), 0)    AS "sells6h",
  COALESCE(count(DISTINCT r.origin) FILTER (WHERE r."timestamp" > b.n - 21600), 0)                  AS "traders6h",

  -- 24 hours
  COALESCE(sum(r."amountUSD"), 0)                                   AS "volume24h",
  COALESCE(sum(r."amountUSD") FILTER (WHERE r."isBuy"), 0)          AS "buyVolume24h",
  COALESCE(sum(r."amountUSD") FILTER (WHERE NOT r."isBuy"), 0)      AS "sellVolume24h",
  count(*)                                                          AS "txns24h",
  count(*) FILTER (WHERE r."isBuy")                                 AS "buys24h",
  count(*) FILTER (WHERE NOT r."isBuy")                             AS "sells24h",
  count(DISTINCT r.origin)                                          AS "traders24h",

  -- Price at the open of each window, and the latest trade price. Percent
  -- change is computed in the app so a zero open renders as "—" rather than ∞.
  (array_agg(r."priceUSD" ORDER BY r."timestamp" DESC))[1]                                          AS "priceLast",
  (array_agg(r."priceUSD" ORDER BY r."timestamp" ASC)  FILTER (WHERE r."timestamp" > b.n - 300))[1]   AS "priceOpen5m",
  (array_agg(r."priceUSD" ORDER BY r."timestamp" ASC)  FILTER (WHERE r."timestamp" > b.n - 3600))[1]  AS "priceOpen1h",
  (array_agg(r."priceUSD" ORDER BY r."timestamp" ASC)  FILTER (WHERE r."timestamp" > b.n - 21600))[1] AS "priceOpen6h",
  (array_agg(r."priceUSD" ORDER BY r."timestamp" ASC))[1]                                           AS "priceOpen24h",

  max(r."timestamp")                                                AS "lastTradeAt"
FROM recent r, bounds b
GROUP BY r.token_id, b.n;

CREATE UNIQUE INDEX token_window_stats_pkey ON token_window_stats (id);
CREATE INDEX token_window_stats_vol24h_idx ON token_window_stats ("volume24h" DESC);
CREATE INDEX token_window_stats_vol6h_idx  ON token_window_stats ("volume6h" DESC);

-- ---------------------------------------------------------------------------
-- wallet_token_pnl
--
-- Weighted-average cost basis, per wallet per token.
--
--   avgCost   = usdSpent / tokensBought
--   realized  = usdReceived - avgCost * LEAST(tokensSold, tokensBought)
--   holdings  = tokensBought - tokensSold
--   unrealized= holdings * (currentPrice - avgCost)
--
-- THREE THINGS THIS GETS RIGHT, each of which produced garbage when missed:
--
-- 1. CANONICAL POOLS ONLY. The indexer refuses to let a non-blessed pool move
--    token-level numbers (handlers/index.ts, `isCanonicalPool`), and this view
--    has to apply the same rule or it disagrees with every other figure on the
--    dashboard. Concretely: an impersonator token launched as "Ethereum"/ETH
--    carries priceUSD ≈ the real ETH price but has only three trades, all in an
--    unblessed pool. Valuing a 2.3M bag of it at that price invented $4.2
--    BILLION of profit for one wallet and put it top of the leaderboard.
--
-- 2. UNREALIZED IS CAPPED BY LIQUIDITY. Mark-to-market on a launchpad token is
--    a fiction the moment the bag is larger than the market: you cannot sell
--    $2M of a coin that trades $19k a day. `exitValueUSD` caps the bag at the
--    token's own 24h volume, and `liquidityCapped` says when that bit. The
--    uncapped figure stays visible as `markValueUSD` — it is just not what
--    `totalPnlUSD` is built from.
--
-- 3. REALIZED IS THE HONEST NUMBER. Proceeds minus basis, both observed. Rank
--    smart money by this; treat unrealized as a claim, not a fact.
--
-- KNOWN LIMIT: holdings are swap-derived. We index PoolManager swaps, not
-- ERC-20 Transfers, so tokens acquired by airdrop, auction settlement, or a
-- plain transfer in have no cost basis. Such a wallet sells more than it bought
-- and the LEAST() clamp books the excess as pure profit — directionally true
-- (it really did receive free tokens), not tax-grade. `basisComplete` is false
-- on every row where that applies.
-- ---------------------------------------------------------------------------

DROP MATERIALIZED VIEW IF EXISTS wallet_token_pnl CASCADE;

CREATE MATERIALIZED VIEW wallet_token_pnl AS
WITH canonical AS (
  -- Mirrors `isCanonicalPool`: a launch with no linked pool yet counts, a
  -- launch whose pool differs from this swap's pool does not.
  SELECT s.origin, s.token_id, s."isBuy", s."amountToken", s."amountUSD",
         s."timestamp"
  FROM "Swap" s
  JOIN "Launch" l ON l.id = s.launch_id
  WHERE l.pool_id IS NULL OR l.pool_id = s.pool_id
),
legs AS (
  SELECT
    c.origin                                                        AS wallet,
    c.token_id,
    count(*)                                                        AS "swapCount",
    count(*) FILTER (WHERE c."isBuy")                               AS "buyCount",
    count(*) FILTER (WHERE NOT c."isBuy")                           AS "sellCount",
    COALESCE(sum(c."amountToken") FILTER (WHERE c."isBuy"), 0)      AS "tokensBought",
    COALESCE(sum(c."amountUSD")   FILTER (WHERE c."isBuy"), 0)      AS "usdSpent",
    COALESCE(sum(c."amountToken") FILTER (WHERE NOT c."isBuy"), 0)  AS "tokensSold",
    COALESCE(sum(c."amountUSD")   FILTER (WHERE NOT c."isBuy"), 0)  AS "usdReceived",
    min(c."timestamp")                                              AS "firstTradeAt",
    max(c."timestamp")                                              AS "lastTradeAt"
  FROM canonical c
  GROUP BY c.origin, c.token_id
),
priced AS (
  SELECT
    l.*,
    t.symbol,
    t.name,
    COALESCE(t."priceUSD", 0)                                       AS "currentPriceUSD",
    COALESCE(tw."volume24h", 0)                                     AS "tokenVolume24h",
    CASE WHEN l."tokensBought" > 0
         THEN l."usdSpent" / l."tokensBought" ELSE 0 END            AS "avgCostUSD",
    GREATEST(l."tokensBought" - l."tokensSold", 0)                  AS holdings
  FROM legs l
  JOIN "Token" t ON t.id = l.token_id
  LEFT JOIN token_window_stats tw ON tw.id = l.token_id
),
valued AS (
  SELECT
    p.*,
    p.holdings * p."currentPriceUSD"                                AS "markValueUSD",
    p.holdings * p."avgCostUSD"                                     AS "holdingsCostUSD",
    -- The bag cannot realistically be exited above one day's whole volume.
    LEAST(p.holdings * p."currentPriceUSD", p."tokenVolume24h")     AS "exitValueUSD",
    p."usdReceived" - p."avgCostUSD" * LEAST(p."tokensSold", p."tokensBought")
                                                                    AS "realizedPnlUSD"
  FROM priced p
)
SELECT
  v.wallet || '-' || v.token_id                                     AS id,
  v.wallet,
  v.token_id,
  v.symbol,
  v.name,
  v."swapCount", v."buyCount", v."sellCount",
  v."tokensBought", v."tokensSold", v."usdSpent", v."usdReceived",
  v."avgCostUSD",
  v."currentPriceUSD",
  v.holdings,
  v."markValueUSD",
  v."exitValueUSD"                                                  AS "holdingsValueUSD",
  v."realizedPnlUSD",
  v."exitValueUSD" - v."holdingsCostUSD"                            AS "unrealizedPnlUSD",
  v."markValueUSD" - v."holdingsCostUSD"                            AS "markUnrealizedPnlUSD",
  v."realizedPnlUSD" + (v."exitValueUSD" - v."holdingsCostUSD")     AS "totalPnlUSD",

  CASE WHEN v."usdSpent" > 0
       THEN (v."realizedPnlUSD" + (v."exitValueUSD" - v."holdingsCostUSD")) / v."usdSpent"
       ELSE NULL END                                                AS "roi",

  (v."markValueUSD" > v."tokenVolume24h")                           AS "liquidityCapped",
  (v."tokensSold" <= v."tokensBought")                              AS "basisComplete",
  v."firstTradeAt",
  v."lastTradeAt"
FROM valued v;

CREATE UNIQUE INDEX wallet_token_pnl_pkey ON wallet_token_pnl (id);
CREATE INDEX wallet_token_pnl_wallet_idx ON wallet_token_pnl (wallet);
CREATE INDEX wallet_token_pnl_token_idx  ON wallet_token_pnl (token_id);
CREATE INDEX wallet_token_pnl_total_idx  ON wallet_token_pnl ("totalPnlUSD" DESC);

-- ---------------------------------------------------------------------------
-- wallet_pnl — the smart-money leaderboard.
--
-- `winRate` counts positions, not dollars: a wallet that is right on 9 dust
-- trades and catastrophically wrong on one big one still shows 0.9 here, which
-- is why `totalPnlUSD` is the default sort and win rate is only ever shown
-- beside it.
-- ---------------------------------------------------------------------------

DROP MATERIALIZED VIEW IF EXISTS wallet_pnl CASCADE;

CREATE MATERIALIZED VIEW wallet_pnl AS
SELECT
  w.wallet                                                          AS id,
  w.wallet,
  count(*)                                                          AS "tokensTraded",
  sum(w."swapCount")                                                AS "swapCount",
  sum(w."usdSpent")                                                 AS "usdSpent",
  sum(w."usdReceived")                                              AS "usdReceived",
  sum(w."realizedPnlUSD")                                           AS "realizedPnlUSD",
  sum(w."unrealizedPnlUSD")                                         AS "unrealizedPnlUSD",
  sum(w."markUnrealizedPnlUSD")                                     AS "markUnrealizedPnlUSD",
  sum(w."totalPnlUSD")                                              AS "totalPnlUSD",
  sum(w."holdingsValueUSD")                                         AS "openValueUSD",
  CASE WHEN sum(w."usdSpent") > 0
       THEN sum(w."totalPnlUSD") / sum(w."usdSpent") ELSE NULL END  AS "roi",
  count(*) FILTER (WHERE w."totalPnlUSD" > 0)                       AS "winners",
  count(*) FILTER (WHERE w."totalPnlUSD" < 0)                       AS "losers",
  CASE WHEN count(*) > 0
       THEN count(*) FILTER (WHERE w."totalPnlUSD" > 0)::numeric / count(*)
       ELSE 0 END                                                   AS "winRate",
  max(w."totalPnlUSD")                                              AS "bestTradePnlUSD",
  min(w."totalPnlUSD")                                              AS "worstTradePnlUSD",
  bool_and(w."basisComplete")                                       AS "basisComplete",
  bool_or(w."liquidityCapped")                                      AS "liquidityCapped",
  min(w."firstTradeAt")                                             AS "firstTradeAt",
  max(w."lastTradeAt")                                              AS "lastTradeAt"
FROM wallet_token_pnl w
GROUP BY w.wallet;

CREATE UNIQUE INDEX wallet_pnl_pkey ON wallet_pnl (id);
CREATE INDEX wallet_pnl_total_idx ON wallet_pnl ("totalPnlUSD" DESC);
CREATE INDEX wallet_pnl_roi_idx   ON wallet_pnl ("roi" DESC);
CREATE INDEX wallet_pnl_last_idx  ON wallet_pnl ("lastTradeAt" DESC);
