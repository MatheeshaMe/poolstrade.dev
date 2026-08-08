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

-- ===========================================================================
-- Funding graph
--
-- Directed address-to-address edges built from TokenTransfer. This is the
-- layer that turns "these two wallets bought the same things" into "this
-- wallet was handed its position by that one".
--
-- Trading flow is excluded at the source: any transfer whose counterparty is
-- the v4 PoolManager or the launcher is protocol plumbing, and including it
-- would make every trader look related to every other trader.
-- ===========================================================================

DROP MATERIALIZED VIEW IF EXISTS funding_edge CASCADE;

CREATE MATERIALIZED VIEW funding_edge AS
WITH moves AS (
  SELECT
    t."from"      AS src,
    t."to"        AS dst,
    t.token_id,
    t."valueUSD",
    t."supplyShare",
    t."preTrade",
    t."fromCreator",
    t."timestamp"
  FROM "TokenTransfer" t
  WHERE t.kind = 'MOVE'
    AND NOT t."counterpartyIsPool"
    AND t."from" <> t."to"
)
SELECT
  src || '-' || dst                                     AS id,
  src,
  dst,
  count(*)                                              AS transfers,
  count(DISTINCT token_id)                              AS tokens,
  sum("valueUSD")                                       AS "usdMoved",
  -- Largest single allocation as a share of supply. The headline number: 0.04
  -- here means "handed 4% of a token in one move".
  max("supplyShare")                                    AS "maxSupplyShare",
  sum("supplyShare")                                    AS "totalSupplyShare",
  -- Pre-trade moves are allocations, not trades. This count is what separates
  -- an insider seed from someone settling a bill.
  count(*) FILTER (WHERE "preTrade")                    AS "preTradeTransfers",
  count(DISTINCT token_id) FILTER (WHERE "preTrade")    AS "preTradeTokens",
  bool_or("fromCreator")                                AS "fromCreator",
  count(DISTINCT token_id) FILTER (WHERE "fromCreator") AS "creatorTokens",
  min("timestamp")                                      AS "firstAt",
  max("timestamp")                                      AS "lastAt"
FROM moves
GROUP BY src, dst;

CREATE UNIQUE INDEX funding_edge_pkey ON funding_edge (id);
CREATE INDEX funding_edge_src_idx     ON funding_edge (src);
CREATE INDEX funding_edge_dst_idx     ON funding_edge (dst);
CREATE INDEX funding_edge_pre_idx     ON funding_edge ("preTradeTransfers" DESC);
CREATE INDEX funding_edge_share_idx   ON funding_edge ("maxSupplyShare" DESC);

-- ---------------------------------------------------------------------------
-- Per-wallet provenance: where did this wallet's bag actually come from?
--
-- This is what resolves the `no basis` badge. A wallet flagged there sold more
-- units than it bought in indexed pools; these rows name the sender, the token
-- and the share of supply involved.
-- ---------------------------------------------------------------------------

DROP MATERIALIZED VIEW IF EXISTS wallet_provenance CASCADE;

CREATE MATERIALIZED VIEW wallet_provenance AS
SELECT
  t."to" || '-' || t.token_id                          AS id,
  t."to"                                               AS wallet,
  t.token_id,
  count(*)                                             AS receipts,
  count(DISTINCT t."from")                             AS senders,
  sum(t."supplyShare")                                 AS "supplyShare",
  sum(t."valueUSD")                                    AS "valueUSD",
  bool_or(t."preTrade")                                AS "anyPreTrade",
  bool_or(t."fromCreator")                             AS "fromCreator",
  min(t."timestamp")                                   AS "firstAt",
  -- The single most meaningful sender: the creator if present, otherwise
  -- whoever moved the largest share of supply.
  (array_agg(t."from" ORDER BY t."fromCreator" DESC, t."supplyShare" DESC))[1]
                                                       AS "topSender"
FROM "TokenTransfer" t
WHERE t.kind IN ('MOVE', 'MINT')
  AND NOT t."counterpartyIsPool"
GROUP BY t."to", t.token_id;

CREATE UNIQUE INDEX wallet_provenance_pkey ON wallet_provenance (id);
CREATE INDEX wallet_provenance_wallet_idx  ON wallet_provenance (wallet);
CREATE INDEX wallet_provenance_pre_idx     ON wallet_provenance ("anyPreTrade");
