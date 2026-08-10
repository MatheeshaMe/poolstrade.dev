#!/usr/bin/env node
// @ts-nocheck
/**
 * Load a venue's tape in the shape the research engine already expects.
 *
 * The launchpad extractor reads a rich schema — Launch, Token, Auction,
 * TokenTransfer. A generated venue has two tables, Pool and Swap. This maps the
 * second onto the first so `winners.ts`, `entities.ts` and the AUC protocol
 * run against Base exactly as they run against Robinhood, with no per-venue
 * branches inside the analysis.
 *
 * ---------------------------------------------------------------------------
 * What a "launch" is on a raw AMM
 *
 * A pool. Not a token — a token can have several pools across fee tiers, and
 * the research unit has always been "a thing that starts trading at a moment in
 * time", which is what a pool is here.
 *
 * `creator` is the pool opener. See `creatorRole` in venues.config.ts: this is
 * an analogy for the launchpad's creator, not the same entity, and every
 * replication claim has to carry that qualifier.
 * ---------------------------------------------------------------------------
 *
 * THREE APPROXIMATIONS, ALL DELIBERATE
 *
 *   1. **Decimals are assumed to be 18.** The venue indexer does not read token
 *      metadata. This is safe for everything the entity study measures because
 *      the label is a price RATIO (peak / start) and a decimal scale factor
 *      cancels out of a ratio. It would NOT be safe for absolute USD sizing,
 *      which is why no net-return figure is produced here.
 *
 *   2. **Size is denominated in the quote asset, not USD.** There is no price
 *      feed. `usd` is set to the quote amount, so `smartMoneyShareUsd` becomes
 *      "share of early quote volume" — monotonically related to the USD version
 *      and therefore identical under a rank-based metric like AUC.
 *
 *   3. **Only pools quoted in a known asset are loaded.** A token/token pool
 *      has no side that means "money", so "buy" is undefined for it.
 */

import { spawn } from "node:child_process";
import { VENUES, venue } from "../../indexers/venues/venues.config.ts";

const PG_CONTAINER = process.env.ENVIO_PG_CONTAINER || "envio-postgres";
const PG_USER = process.env.ENVIO_PG_USER || "postgres";
const PG_DB = process.env.ENVIO_PG_DB || "envio-dev";
const DATABASE_URL = process.env.DATABASE_URL || "";

/**
 * Assets that count as "money" on each chain, lowercase.
 *
 * A swap is a BUY when the trader pays one of these and receives the other
 * side. Without a quote asset the direction of a trade is not defined, so pools
 * that pair two unknown tokens are skipped rather than guessed at.
 */
export const QUOTES = {
  8453: {
    // Uniswap v4 represents native ETH as address(0), and on Base it is the
    // single most common quote — 1,006 of 4,964 v4 pools. Omitting it discards
    // most of the venue.
    "0x0000000000000000000000000000000000000000": 18,
    "0x4200000000000000000000000000000000000006": 18, // WETH
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": 6, // USDC — SIX decimals
    "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca": 6, // USDbC
    "0x50c5725949a6f0c72e6c4a641f24049a917db0cb": 18, // DAI
  },
  4663: {
    "0x0000000000000000000000000000000000000000": 18, // native
    "0x4200000000000000000000000000000000000006": 18, // WETH
  },
};

function psqlArgs(sqlText) {
  const base = DATABASE_URL
    ? ["psql", DATABASE_URL]
    : ["docker", "exec", "-i", PG_CONTAINER, "psql", "-U", PG_USER, "-d", PG_DB];
  return { cmd: base[0], args: [...base.slice(1), "-v", "ON_ERROR_STOP=1", "-f", "-"], sqlText };
}

/** Streamed COPY, so a multi-million-row venue does not have to fit in memory twice. */
function copyOutEach(query, onRow) {
  const sqlText = `COPY (${query}) TO STDOUT WITH CSV HEADER;`;
  const { cmd, args } = psqlArgs(sqlText);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    let header = null;
    let row = [];
    let field = "";
    let quoted = false;
    let count = 0;

    const endRow = () => {
      row.push(field);
      field = "";
      if (header === null) header = row;
      else if (row.length === header.length) {
        const o = {};
        for (let c = 0; c < header.length; c++) o[header[c]] = row[c];
        onRow(o);
        count += 1;
      }
      row = [];
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        if (quoted) {
          if (ch === '"') {
            if (chunk[i + 1] === '"') {
              field += '"';
              i += 1;
            } else quoted = false;
          } else field += ch;
          continue;
        }
        if (ch === '"') quoted = true;
        else if (ch === ",") {
          row.push(field);
          field = "";
        } else if (ch === "\n") endRow();
        else if (ch !== "\r") field += ch;
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (field.length || row.length) endRow();
      code === 0 ? resolve(count) : reject(new Error(`psql exited ${code}\n${err.trim().slice(0, 400)}`));
    });
    child.stdin.end(sqlText);
  });
}

const n = (v) => (v === "" || v == null ? 0 : Number(v));
const big = (v) => {
  if (v === "" || v == null) return 0n;
  const s = String(v);
  const d = s.indexOf(".");
  try {
    return BigInt(d === -1 ? s : s.slice(0, d));
  } catch {
    return 0n;
  }
};

/**
 * Build launch-shaped timelines for one venue.
 *
 * Returns the same `{ timelines, meta }` contract as the launchpad extractor,
 * so downstream code cannot tell the difference.
 */
export async function loadVenueTimelines(name, { verbose = true, minSwaps = 2 } = {}) {
  const v = venue(name);
  if (!v.managed) throw new Error(`${name} is the launchpad — use tools/research/extract.ts`);
  const log = (m) => verbose && process.stderr.write(`${m}\n`);
  const S = v.schema;
  const isV2 = v.kind === "univ2";
  const quoteTable = QUOTES[v.chainId];
  if (!quoteTable) throw new Error(`no quote assets registered for chain ${v.chainId}`);
  const quotes = Object.keys(quoteTable);
  const quoteList = quotes.map((q) => `'${q}'`).join(",");

  // Pin a ceiling so two runs over a syncing venue see the same tape.
  let ceiling = 0;
  await copyOutEach(`SELECT coalesce(max("blockNumber"),0) AS b FROM ${S}."Swap"`, (r) => (ceiling = n(r.b)));
  let tapeEndTs = 0;
  await copyOutEach(
    `SELECT coalesce(max("timestamp"),0) AS t FROM ${S}."Swap" WHERE "blockNumber" <= ${ceiling}`,
    (r) => (tapeEndTs = n(r.t)),
  );
  log(`· ${name}: ceiling block ${ceiling.toLocaleString()}, tape ends ${new Date(tapeEndTs * 1000).toISOString()}`);

  const timelines = new Map();
  let skippedNoQuote = 0;

  await copyOutEach(
    `SELECT id, token0, token1, fee, creator, "createdAtBlock" AS cb, "createdAtTimestamp" AS ct
     FROM ${S}."Pool"
     WHERE lower(token0) IN (${quoteList}) OR lower(token1) IN (${quoteList})`,
    (r) => {
      const t0 = String(r.token0).toLowerCase();
      const t1 = String(r.token1).toLowerCase();
      const quoteIsToken0 = quotes.includes(t0);
      // Quote decimals vary — USDC is 6, WETH is 18. Dividing a USDC amount by
      // 1e18 rounds every trade to zero, which silently empties every
      // size-weighted feature.
      const quoteDecimals = quoteTable[quoteIsToken0 ? t0 : t1] ?? 18;
      timelines.set(r.id, {
        launch: r.id,
        token: quoteIsToken0 ? r.token1 : r.token0,
        symbol: "",
        path: "VENUE",
        status: "LIVE",
        creator: String(r.creator || "").toLowerCase(),
        createdAt: n(r.ct),
        tradeableAt: n(r.ct),
        firstSwapAt: null,
        blocksToFirstSwap: -1,
        decimals: 18,
        poolFeeStatic: n(r.fee),
        tickSpacing: 0,
        hooks: "",
        // The launched token is currency1 when the quote is currency0.
        tokenIsCurrency: quoteIsToken0 ? 1 : 0,
        quoteDecimals,
        isNativeQuote: false,
        initialLiquidityUsd: 0,
        poolCreatedAt: n(r.ct),
        hasAuction: false,
        tapeEndTs,
        createdAtBlock: n(r.cb),
        swaps: [],
        bids: [],
        preTrade: [],
        altPools: [],
        liquidityEvents: [],
      });
    },
  );
  log(`  ${timelines.size} quoted pools`);

  const priceCols = isV2
    ? `s.reserve0 AS r0, s.reserve1 AS r1`
    : `s."sqrtPriceX96" AS sqrt_price, s.tick AS tick, s.liquidity AS liquidity`;

  const swapCount = await copyOutEach(
    `SELECT s.pool_id AS pool, s."timestamp" AS ts, s."blockNumber" AS block, s."logIndex" AS log_index,
            s.origin AS origin, s.amount0 AS a0, s.amount1 AS a1, ${priceCols}
     FROM ${S}."Swap" s
     WHERE s."blockNumber" <= ${ceiling}
     ORDER BY s.pool_id, s."blockNumber", s."logIndex"`,
    (r) => {
      const tl = timelines.get(r.pool);
      if (!tl) return;
      const a0 = big(r.a0);
      const a1 = big(r.a1);
      // The trader receives the launched token on a buy. With the swapper-delta
      // convention both venues use, that is a positive amount on the token side.
      const tokenDelta = tl.tokenIsCurrency === 1 ? a1 : a0;
      const quoteDelta = tl.tokenIsCurrency === 1 ? a0 : a1;
      const isBuy = tokenDelta > 0n;
      const absQuote =
        Number(quoteDelta < 0n ? -quoteDelta : quoteDelta) / 10 ** (tl.quoteDecimals ?? 18);

      tl.swaps.push({
        ts: n(r.ts),
        block: n(r.block),
        logIndex: n(r.log_index),
        origin: String(r.origin || "").toLowerCase(),
        isBuy,
        // No price feed on a venue: size is quote-denominated. Rank-based
        // metrics are unaffected; absolute USD figures are not produced.
        usd: absQuote,
        quote: absQuote,
        tokens: Number(tokenDelta < 0n ? -tokenDelta : tokenDelta) / 1e18,
        price: 0,
        sqrtPriceX96: isV2 ? 0n : big(r.sqrt_price),
        tick: isV2 ? 0 : n(r.tick),
        liquidity: isV2 ? 0n : big(r.liquidity),
        feePips: tl.poolFeeStatic,
        reserve0: isV2 ? big(r.r0) : 0n,
        reserve1: isV2 ? big(r.r1) : 0n,
      });
    },
  );
  log(`  ${swapCount.toLocaleString()} swaps`);

  // Finalise: derive first-swap facts and drop pools with no usable tape.
  let dropped = 0;
  for (const [id, tl] of timelines) {
    if (tl.swaps.length < minSwaps) {
      timelines.delete(id);
      dropped += 1;
      continue;
    }
    tl.firstSwapAt = tl.swaps[0].ts;
    tl.blocksToFirstSwap = Math.max(0, tl.swaps[0].block - tl.createdAtBlock);
  }
  log(`  ${timelines.size} pools with >= ${minSwaps} swaps (${dropped} dropped, ${skippedNoQuote} unquoted)`);

  return {
    timelines,
    meta: { venue: name, chainId: v.chainId, kind: v.kind, schema: S, ceilingBlock: ceiling, tapeEndTs },
  };
}

export { VENUES, venue };
