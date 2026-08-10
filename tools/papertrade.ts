#!/usr/bin/env node
// @ts-nocheck
/**
 * Paper trading — creator-reputation strategy.
 *
 *   node tools/papertrade.ts init                 # create tables
 *   node tools/papertrade.ts tick                 # one settle+scan+manage pass
 *   node tools/papertrade.ts run                  # poll forever
 *   node tools/papertrade.ts report               # paper vs backtest structure
 *   node tools/papertrade.ts replay --from BLOCK  # validate the recorder on history
 *
 * ---------------------------------------------------------------------------
 * This is a RECORDER, not an optimiser.
 *
 * Every parameter below is FROZEN at the value the backtest produced. Nothing
 * in this file tunes anything. The moment a threshold gets adjusted because the
 * paper results looked better the other way, this stops being a prospective
 * test and becomes another backtest with extra steps — which is the single
 * easiest way to destroy the only genuinely out-of-sample evidence available.
 *
 * The strategy under test (docs/research/FINDINGS.md §9):
 *
 *     creator prior win rate >= 34%   (>= 1 prior settled launch)
 *     entry  = first print in a block > firstSwapBlock + 2
 *     exit   = 20% drawdown from running high, or +1h, whichever first
 *     size   = $100 notional, paper
 *
 * ## Why rejected launches are recorded too
 *
 * Recording only the launches we traded would rebuild, inside the live system,
 * exactly the survivorship bias the research harness spent its whole life
 * avoiding. The rejection rows are what make it possible to ask afterwards
 * whether the filter actually discriminated, rather than only whether the
 * trades it took happened to work.
 *
 * ## What "block 3" means, precisely
 *
 * Blocks are counted from the launch's **first swap**, not from token creation
 * and not from pool initialisation. Measured on this chain: token creation to
 * first swap is a median of 1 block (0s); first swap to the entry print is a
 * median of 36 blocks (4s), because these pools are sparse and the next print
 * simply takes that long to arrive. The strategy therefore queues for the next
 * available print rather than racing for a block, and the realistic budget from
 * token creation to entry is ~1s at p25 and ~6s at p50.
 * ---------------------------------------------------------------------------
 */

import { spawn } from "node:child_process";
import { simulateFill, orientation, spotFromSqrt } from "./research/fills.ts";

// --- FROZEN STRATEGY PARAMETERS --------------------------------------------
// Do not tune. See the header.

/** Minimum prior win rate for a creator to be on the whitelist. */
export const MIN_CREATOR_WIN_RATE = 0.34;
/** Creator must have at least this many settled prior launches. */
export const MIN_CREATOR_LAUNCHES = 1;
/** Entry is the first print in a block strictly greater than firstSwap + this. */
export const ENTRY_BLOCK_OFFSET = 2;
/** Exit on this drawdown from the running high since entry. */
export const DRAWDOWN_STOP = 0.20;
/** Hard time stop. */
export const HORIZON_S = 3600;
/** Paper notional per trade, USD. */
export const SIZE_USD = 100;
/** A prior launch counts as a "win" if its peak exceeded this within LABEL_H. */
export const WIN_THRESHOLD = 0.50;
/** Window over which a launch's win/loss label is decided and becomes knowable. */
export const LABEL_HORIZON_S = 3600;
/** Round-trip gas, USD. */
export const GAS_USD = 0.02;

/**
 * The strategies under simultaneous test.
 *
 * All four share the SAME entry rule, exit rule, horizon and size, so the only
 * thing that differs is the selection signal — which is what makes their
 * results comparable and what makes running them in parallel worth doing.
 *
 * Thresholds were taken from the **p96 quantile of the training cohort**, one
 * uniform rule applied to every signal rather than the best cut for each. That
 * is deliberate: choosing a different quantile per strategy would be exactly
 * the per-strategy tuning this whole exercise exists to avoid, and it would
 * make the four incomparable.
 *
 * `dead` marks a signal registered but not runnable, so the hypothesis count
 * stays honest and a missing input never masquerades as a null result.
 */
export const STRATEGIES = [
  {
    id: "creatorRate",
    label: "creator prior win rate >= 34%",
    threshold: 0.34,
    score: (f) => (f.creatorLaunches > 0 ? f.creatorRate : -1),
    note: "the incumbent from FINDINGS.md §9; threshold predates the p96 rule",
  },
  {
    id: "creatorShrunk",
    label: "shrunk creator rate >= 0.2955",
    threshold: 0.2955,
    score: (f) => f.creatorRateShrunk,
    note: "best single feature, holdout AUC 0.766 — separates proven-bad from unknown",
  },
  {
    id: "best3Buyer",
    label: "best of first 3 buyers >= 0.60",
    threshold: 0.60,
    score: (f) => (f.n3Reached ? f.best3BuyerRate : -1),
    /**
     * This signal does NOT resolve at the shared entry block.
     *
     * The third distinct buyer arrives after `firstSwapBlock + 2` in 58% of
     * launches, lagging it by a median of 2 blocks and a p90 of 600. Entering at
     * the shared block would trade on a signal that did not exist yet — which is
     * exactly what the first version of this recorder did, and it is why its
     * 44.5% hit rate was not real.
     */
    signalBlock: (f, fb) => Math.max(fb + ENTRY_BLOCK_OFFSET, f.n3Block ?? fb + ENTRY_BLOCK_OFFSET),
    note: "buyer family; entry deferred to the block the 3rd buyer arrives",
  },
  {
    id: "smartMoney",
    label: "smart-money share of early USD >= 0.76",
    threshold: 0.7599,
    score: (f) => f.smartMoneyShareUsd,
    note: "holdout AUC 0.568 — survives FDR but does NOT beat raw early USD (0.589)",
  },
  {
    id: "funderBest",
    label: "best funder win rate (of creator or early buyers) >= 1.00",
    threshold: 1.0,
    score: (f) => f.funderBestWinRate,
    /**
     * A6, unblocked 2026-08-09 once tools/funding.ts finished crawling
     * native_transfer (1.83M edges, 40k funders). The strongest feature found
     * after creatorRateShrunk: holdout AUC 0.746 [0.687, 0.808], and it holds
     * up at AUC 0.696 restricted to launches with no useful creator signal —
     * so it is not simply re-detecting the creator/buyer families through a
     * different door (Spearman 0.43 vs creator, 0.49 vs buyer — comparable to
     * how those two families correlate with EACH OTHER, i.e. related but
     * distinct). Threshold is exactly 1.0 because the p96 cut on train landed
     * there: it selects funders with a spotless record, not merely a good one.
     */
    note: "holdout AUC 0.746 [0.687,0.808]; independent even when creator signal is absent (0.696)",
  },
];

/** Default: the signal is known at the shared entry block. */
export const DEFAULT_SIGNAL_BLOCK = (f, fb) => fb + ENTRY_BLOCK_OFFSET;

/** Prior win rate at or above which a wallet counts as proven. */
export const PROVEN_RATE = 0.34;
/** Shrinkage constants, frozen. Not tuned. */
export const SHRINK_K = 5;
export const SHRINK_PRIOR = 0.10;

// --- plumbing ---------------------------------------------------------------

const PG_CONTAINER = process.env.ENVIO_PG_CONTAINER || "envio-postgres";
const PG_USER = process.env.ENVIO_PG_USER || "postgres";
const PG_DB = process.env.ENVIO_PG_DB || "envio-dev";
const DATABASE_URL = process.env.DATABASE_URL || "";
const POLL_MS = Number(process.env.PAPER_POLL_MS || 30_000);

function psql(sql, { csv = false } = {}) {
  const [cmd, base] = DATABASE_URL
    ? ["psql", [DATABASE_URL]]
    : ["docker", ["exec", "-i", PG_CONTAINER, "psql", "-U", PG_USER, "-d", PG_DB]];
  const args = [...base, "-v", "ON_ERROR_STOP=1", ...(csv ? [] : ["-t", "-A"]), "-f", "-"];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (c) =>
      c === 0 ? resolve(out) : reject(new Error(`psql exited ${c}\n${err.trim().slice(0, 600)}`)),
    );
    child.stdin.end(sql);
  });
}

/** Rows as objects, via CSV so token names with commas cannot break parsing. */
async function query(sql) {
  const text = await psql(`COPY (${sql}) TO STDOUT WITH CSV HEADER;`);
  const lines = text.split("\n").filter((l) => l.length);
  if (!lines.length) return [];
  const split = (line) => {
    const out = [];
    let f = "";
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) {
        if (c === '"') {
          if (line[i + 1] === '"') {
            f += '"';
            i++;
          } else q = false;
        } else f += c;
      } else if (c === '"') q = true;
      else if (c === ",") {
        out.push(f);
        f = "";
      } else f += c;
    }
    out.push(f);
    return out;
  };
  const head = split(lines[0]);
  return lines.slice(1).map((l) => {
    const cells = split(l);
    const o = {};
    head.forEach((h, i) => (o[h] = cells[i]));
    return o;
  });
}

const n = (v) => (v === "" || v == null ? 0 : Number(v));
const big = (v) => {
  if (v === "" || v == null) return 0n;
  const d = String(v).indexOf(".");
  try {
    return BigInt(d === -1 ? v : String(v).slice(0, d));
  } catch {
    return 0n;
  }
};
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

// --- schema -----------------------------------------------------------------

const DDL = `
-- Chronological creator ledger. Only launches whose label window has CLOSED
-- are ever folded in, which is what keeps reputation point-in-time.
CREATE TABLE IF NOT EXISTS paper_creator (
  creator        text PRIMARY KEY,
  launches       integer NOT NULL DEFAULT 0,
  wins           integer NOT NULL DEFAULT 0,
  "lastSettledAt" bigint NOT NULL DEFAULT 0
);

-- Early buyers of each settled launch. This is what makes WALLET reputation
-- computable chronologically: a wallet's record is the set of settled launches
-- it bought early in, and the settle timestamp is what gates it.
CREATE TABLE IF NOT EXISTS paper_settled_buyer (
  launch_id text NOT NULL,
  wallet    text NOT NULL,
  PRIMARY KEY (launch_id, wallet)
);
CREATE INDEX IF NOT EXISTS paper_settled_buyer_wallet_idx ON paper_settled_buyer (wallet);

-- Funders (the wallet that last sent ETH to a creator or early buyer, before
-- that launch's first swap) of each settled launch. Same chronological pattern
-- as paper_settled_buyer, one step further up the funding graph.
CREATE TABLE IF NOT EXISTS paper_settled_funder (
  launch_id text NOT NULL,
  funder    text NOT NULL,
  PRIMARY KEY (launch_id, funder)
);
CREATE INDEX IF NOT EXISTS paper_settled_funder_idx ON paper_settled_funder (funder);

-- Which launches have already been folded into the ledger.
CREATE TABLE IF NOT EXISTS paper_settled (
  launch_id   text PRIMARY KEY,
  creator     text NOT NULL,
  won         boolean NOT NULL,
  peak        double precision NOT NULL,
  "settledAt" bigint NOT NULL
);

-- EVERY eligible launch, taken or not. Rejections are recorded deliberately:
-- without them the live system rebuilds survivorship bias.
CREATE TABLE IF NOT EXISTS paper_decision (
  strategy              text NOT NULL,
  launch_id             text NOT NULL,
  creator               text NOT NULL,
  symbol                text,
  "createdAtTimestamp"  bigint NOT NULL,
  "firstSwapAtTimestamp" bigint,
  "firstSwapBlock"      bigint,
  "creatorPriorLaunches" integer NOT NULL,
  "creatorPriorWins"    integer NOT NULL,
  "creatorWinRate"      double precision NOT NULL,
  decision              text NOT NULL,        -- TAKEN | REJECTED
  reason                text NOT NULL,
  "decidedAt"           bigint NOT NULL,      -- wall clock of the decision
  "signalBlock"         bigint,               -- block at which signal resolved
  score                 double precision,     -- the strategy's own score
  PRIMARY KEY (strategy, launch_id)
);

CREATE TABLE IF NOT EXISTS paper_position (
  strategy         text NOT NULL,
  launch_id        text NOT NULL,
  creator          text NOT NULL,
  symbol           text,
  "sizeUsd"        double precision NOT NULL,
  "entryBlock"     bigint,
  "entryTs"        bigint,
  "entryPrice"     double precision,
  "entryImpactBps" double precision,
  "feeBpsPerSide"  double precision,
  "tokensHeld"     double precision,
  -- Entry sqrt price BEFORE and AFTER our own buy. The exit must be priced
  -- against the observed pool displaced by the same ratio, otherwise our own
  -- impact is charged twice: once walking up the curve and once failing to
  -- walk back down it. See tools/research/outcomes.ts and selftest check 2.
  "entrySqrtBefore" text,
  "entrySqrtAfter"  text,
  "entryLatencyS"  integer,          -- first swap -> entry print
  "signalLatencyS" integer,          -- token creation -> entry print
  "runningHigh"    double precision,
  status           text NOT NULL,    -- OPEN | CLOSED | NO_FILL
  "exitBlock"      bigint,
  "exitTs"         bigint,
  "exitPrice"      double precision,
  "exitReason"     text,
  "maxDrawdown"    double precision,
  "netUsd"         double precision,
  "netReturn"      double precision,
  "openedAt"       bigint NOT NULL,
  "closedAt"       bigint,
  PRIMARY KEY (strategy, launch_id)
);

CREATE INDEX IF NOT EXISTS paper_position_status_idx ON paper_position (status);
CREATE INDEX IF NOT EXISTS paper_decision_dec_idx    ON paper_decision (decision);
`;

// --- data access ------------------------------------------------------------

/** Swaps for a launch, canonical pool only, in true event order. */
async function swapsFor(launchId, { fromBlock = 0 } = {}) {
  const rows = await query(`
    SELECT s."timestamp" AS ts, s."blockNumber" AS block, s."logIndex" AS log_index,
           s."isBuy" AS is_buy, s."amountUSD" AS usd, s."amountToken" AS tokens,
           s."amountQuote" AS quote, s."sqrtPriceX96" AS sqrt_price,
           s.liquidity AS liquidity, s.fee AS fee
    FROM "Swap" s JOIN "Launch" l ON l.id = s.launch_id
    WHERE s.launch_id = ${q(launchId)} AND l.pool_id = s.pool_id
      AND s."blockNumber" >= ${fromBlock}
    ORDER BY s."blockNumber", s."logIndex"
  `);
  return rows.map((r) => ({
    ts: n(r.ts),
    block: n(r.block),
    logIndex: n(r.log_index),
    isBuy: r.is_buy === "t" || r.is_buy === "true",
    usd: n(r.usd),
    tokens: n(r.tokens),
    quote: n(r.quote),
    sqrtPriceX96: big(r.sqrt_price),
    liquidity: big(r.liquidity),
    feePips: n(r.fee),
  }));
}

/**
 * Swaps for many launches at once, grouped by launch.
 *
 * Every round trip here is a `docker exec` into psql, so doing this per launch
 * turns a replay over six thousand launches into twelve thousand process
 * spawns. Batching is the difference between a replay that finishes and one
 * that does not.
 */
async function swapsForMany(launchIds, { withinS = null, maxPerLaunch = null } = {}) {
  const out = new Map();
  if (!launchIds.length) return out;
  for (let i = 0; i < launchIds.length; i += 400) {
    const chunk = launchIds.slice(i, i + 400);
    /**
     * `maxPerLaunch` caps the prefix pulled per launch. The scan only needs the
     * first few blocks plus enough to find three distinct buyers; the biggest
     * launch in this dataset has ~100k swaps, and pulling full tapes for a
     * whole batch exhausts the heap before any decision is made.
     */
    const rows = await query(
      maxPerLaunch
        ? `SELECT launch, ts, block, log_index, origin, is_buy, usd, tokens, quote, sqrt_price, liquidity, fee
           FROM (
             SELECT s.launch_id AS launch, s."timestamp" AS ts, s."blockNumber" AS block,
                    s."logIndex" AS log_index, s.origin AS origin, s."isBuy" AS is_buy, s."amountUSD" AS usd,
                    s."amountToken" AS tokens, s."amountQuote" AS quote,
                    s."sqrtPriceX96" AS sqrt_price, s.liquidity AS liquidity, s.fee AS fee,
                    row_number() OVER (PARTITION BY s.launch_id
                                       ORDER BY s."blockNumber", s."logIndex") AS rn
             FROM "Swap" s JOIN "Launch" l ON l.id = s.launch_id
             WHERE s.launch_id IN (${chunk.map(q).join(",")}) AND l.pool_id = s.pool_id
           ) z WHERE rn <= ${maxPerLaunch}
           ORDER BY launch, block, log_index`
        : `SELECT s.launch_id AS launch, s."timestamp" AS ts, s."blockNumber" AS block,
             s."logIndex" AS log_index, s.origin AS origin, s."isBuy" AS is_buy, s."amountUSD" AS usd,
             s."amountToken" AS tokens, s."amountQuote" AS quote,
             s."sqrtPriceX96" AS sqrt_price, s.liquidity AS liquidity, s.fee AS fee
      FROM "Swap" s JOIN "Launch" l ON l.id = s.launch_id
      WHERE s.launch_id IN (${chunk.map(q).join(",")}) AND l.pool_id = s.pool_id
        ${withinS ? `AND s."timestamp" <= l."firstSwapAtTimestamp" + ${withinS}` : ""}
      ORDER BY s.launch_id, s."blockNumber", s."logIndex"`,
    );
    for (const r of rows) {
      let arr = out.get(r.launch);
      if (!arr) out.set(r.launch, (arr = []));
      arr.push({
        ts: n(r.ts),
        block: n(r.block),
        logIndex: n(r.log_index),
        origin: r.origin,
        isBuy: r.is_buy === "t" || r.is_buy === "true",
        usd: n(r.usd),
        tokens: n(r.tokens),
        quote: n(r.quote),
        sqrtPriceX96: big(r.sqrt_price),
        liquidity: big(r.liquidity),
        feePips: n(r.fee),
      });
    }
  }
  return out;
}

/** Pool orientation for many launches at once. */
async function poolInfoForMany(launchIds) {
  const out = new Map();
  if (!launchIds.length) return out;
  for (let i = 0; i < launchIds.length; i += 400) {
    const chunk = launchIds.slice(i, i + 400);
    const rows = await query(`
      SELECT l.id AS launch, COALESCE(t.decimals,18) AS decimals,
             COALESCE(p."tokenIsCurrency",1) AS tic
      FROM "Launch" l LEFT JOIN "Token" t ON t.id=l.token_id
      LEFT JOIN "Pool" p ON p.id=l.pool_id
      WHERE l.id IN (${chunk.map(q).join(",")})
    `);
    for (const r of rows)
      out.set(r.launch, orientation({ decimals: n(r.decimals) || 18, tokenIsCurrency: n(r.tic) }));
  }
  return out;
}

/** Orientation and decimals for a launch's canonical pool. */
async function poolInfoFor(launchId) {
  const r = (
    await query(`
    SELECT COALESCE(t.decimals,18) AS decimals, COALESCE(p."tokenIsCurrency",1) AS tic
    FROM "Launch" l LEFT JOIN "Token" t ON t.id=l.token_id
    LEFT JOIN "Pool" p ON p.id=l.pool_id WHERE l.id=${q(launchId)}
  `)
  )[0];
  return orientation({ decimals: n(r?.decimals) || 18, tokenIsCurrency: n(r?.tic) });
}

/** Head timestamp of the indexed tape — our "now". */
async function tapeNow() {
  const r = (await query(`SELECT COALESCE(max("timestamp"),0) AS t FROM "Swap"`))[0];
  return n(r?.t);
}

// --- settle: fold closed launches into the creator ledger -------------------

/**
 * Score every launch whose label window has closed and that is not yet folded
 * in. This is the only thing that writes reputation, and it can only ever see
 * launches that finished — which is what makes the whitelist point-in-time.
 */
/**
 * Last wallet that sent ETH to each of `wallets`, for every transfer on
 * record — not just the one before some cutoff. The cutoff is applied per
 * launch by `funderAt`, because different launches need the answer as of
 * different timestamps and a single global "funder" would not be point-in-time.
 */
async function lastFunderBefore(wallets) {
  const out = new Map();
  if (!wallets.length) return out;
  for (let i = 0; i < wallets.length; i += 1500) {
    const chunk = wallets.slice(i, i + 1500);
    const rows = await query(`
      SELECT "to" AS wallet, "from" AS funder, "timestamp" AS ts
      FROM native_transfer WHERE "to" IN (${chunk.map(q).join(",")})
      ORDER BY "to", "timestamp"
    `);
    for (const r of rows) {
      let arr = out.get(r.wallet);
      if (!arr) out.set(r.wallet, (arr = []));
      arr.push({ funder: r.funder, ts: n(r.ts) });
    }
  }
  return out;
}

/** The funder of `wallet` as of strictly before `ts`, or null. */
function funderAt(fundHist, wallet, ts) {
  const h = fundHist.get(wallet);
  if (!h) return null;
  let best = null;
  for (const e of h) {
    if (e.ts < ts) best = e.funder;
    else break;
  }
  return best;
}

async function settle() {
  const now = await tapeNow();
  const pending = await query(`
    SELECT l.id AS launch, l.creator_id AS creator,
           l."firstSwapAtTimestamp" AS first_swap
    FROM "Launch" l
    LEFT JOIN paper_settled ps ON ps.launch_id = l.id
    WHERE ps.launch_id IS NULL
      AND l."firstSwapAtTimestamp" IS NOT NULL
      AND l."firstSwapAtTimestamp" + ${LABEL_HORIZON_S} <= ${now}
    ORDER BY l."firstSwapAtTimestamp"
    LIMIT 800
  `);
  if (!pending.length) return 0;

  const ids = pending.map((p) => p.launch);
  const tapes = await swapsForMany(ids, { withinS: LABEL_HORIZON_S, maxPerLaunch: 4000 });
  const infos = await poolInfoForMany(ids);

  // Wallets whose funder we may need: creators plus every early buyer of every
  // settling launch. One batched lookup rather than one per launch.
  const walletsNeedingFunder = new Set(pending.map((p) => p.creator));
  const earlyBuyersOf = new Map();
  for (const p of pending) {
    const swaps = tapes.get(p.launch);
    if (!swaps || !swaps.length) continue;
    const fb = swaps[0].block;
    const seen = new Set();
    for (const sw of swaps) {
      if (sw.block > fb + ENTRY_BLOCK_OFFSET) break;
      if (sw.isBuy && sw.origin) seen.add(sw.origin);
    }
    earlyBuyersOf.set(p.launch, seen);
    for (const w of seen) walletsNeedingFunder.add(w);
  }
  const fundHist = await lastFunderBefore([...walletsNeedingFunder]);

  const rows = [];
  const buyerRows = [];
  const funderRows = [];
  for (const p of pending) {
    const swaps = tapes.get(p.launch);
    if (!swaps || !swaps.length) continue;
    const o = infos.get(p.launch);
    if (!o) continue;
    const t0 = n(p.first_swap);
    const fb = swaps[0].block;
    const lastEarly = fb + ENTRY_BLOCK_OFFSET;

    // Baseline is the price after the observation window, exactly as in the
    // research label — so the early prints cannot create the spike they predict.
    let p0 = 0;
    for (const s of swaps) {
      if (s.block > lastEarly) break;
      const px = spotFromSqrt(s.sqrtPriceX96, o);
      if (px > 0) p0 = px;
    }
    if (!(p0 > 0)) continue;

    let peak = p0;
    for (const s of swaps) {
      if (s.block <= lastEarly) continue;
      if (s.ts > t0 + LABEL_HORIZON_S) break;
      const px = spotFromSqrt(s.sqrtPriceX96, o);
      if (px > peak) peak = px;
    }
    const ret = peak / p0 - 1;
    rows.push(
      `(${q(p.launch)},${q(p.creator)},${ret > WIN_THRESHOLD},${ret},${t0 + LABEL_HORIZON_S})`,
    );
    // Early buyers, so wallet reputation is reconstructible chronologically.
    const seen = new Set();
    for (const sw of swaps) {
      if (sw.block > lastEarly) break;
      // A missing origin means the column was not selected. Recording it would
      // collapse every wallet onto one key and make reputation globally shared,
      // which reads as a spectacular signal and is pure plumbing.
      if (sw.isBuy && sw.origin) seen.add(sw.origin);
    }
    for (const w of seen) buyerRows.push(`(${q(p.launch)},${q(w)})`);

    // Funders of the creator and every early buyer, evaluated at THIS launch's
    // own first-swap timestamp — a wallet funded after that instant is not
    // information this launch's decision could have used.
    const funderSet = new Set();
    const cf = funderAt(fundHist, p.creator, t0);
    if (cf) funderSet.add(cf);
    for (const w of earlyBuyersOf.get(p.launch) || []) {
      const bf = funderAt(fundHist, w, t0);
      if (bf) funderSet.add(bf);
    }
    for (const f of funderSet) funderRows.push(`(${q(p.launch)},${q(f)})`);
  }
  if (!rows.length) return 0;

  for (let i = 0; i < buyerRows.length; i += 1000) {
    await psql(`INSERT INTO paper_settled_buyer (launch_id, wallet)
      VALUES ${buyerRows.slice(i, i + 1000).join(",")} ON CONFLICT DO NOTHING;`);
  }
  for (let i = 0; i < funderRows.length; i += 1000) {
    await psql(`INSERT INTO paper_settled_funder (launch_id, funder)
      VALUES ${funderRows.slice(i, i + 1000).join(",")} ON CONFLICT DO NOTHING;`);
  }
  await psql(`
    INSERT INTO paper_settled (launch_id, creator, won, peak, "settledAt")
    VALUES ${rows.join(",")} ON CONFLICT (launch_id) DO NOTHING;

    INSERT INTO paper_creator (creator, launches, wins, "lastSettledAt")
    SELECT creator, count(*), count(*) FILTER (WHERE won), max("settledAt")
    FROM paper_settled GROUP BY creator
    ON CONFLICT (creator) DO UPDATE
      SET launches = EXCLUDED.launches,
          wins = EXCLUDED.wins,
          "lastSettledAt" = EXCLUDED."lastSettledAt";
  `);
  return rows.length;
}

// --- scan: decide on launches that have just started trading ----------------

/**
 * Record a decision for every launch that has a first swap and no decision yet.
 *
 * Both outcomes are written. The reputation read is scoped to what had settled
 * strictly before this launch's first swap, so a launch cannot be judged using
 * a sibling that had not finished.
 */
async function scan() {
  const now = await tapeNow();
  const fresh = await query(`
    SELECT l.id AS launch, l.creator_id AS creator, t.symbol AS symbol,
           l."createdAtTimestamp" AS created, l."firstSwapAtTimestamp" AS first_swap
    FROM "Launch" l
    LEFT JOIN "Token" t ON t.id = l.token_id
    -- "Fresh" means missing ANY of the registered strategies, not just the
    -- first one ever added. Anchoring on a single strategy meant that adding
    -- funderBest after launches had already been decided under the first four
    -- left them permanently stuck at 4/5 -- the anchor strategy already
    -- existed, so the launch never came back through this query again.
    -- Counting distinct strategies is what lets a newly added strategy
    -- backfill onto old launches; existing decisions are protected by
    -- ON CONFLICT DO NOTHING below, so revisiting them is a no-op.
    LEFT JOIN (
      SELECT launch_id, count(DISTINCT strategy) AS n FROM paper_decision GROUP BY 1
    ) dc ON dc.launch_id = l.id
    WHERE COALESCE(dc.n, 0) < ${STRATEGIES.length} AND l."firstSwapAtTimestamp" IS NOT NULL
    ORDER BY l."firstSwapAtTimestamp"
    LIMIT 800
  `);
  if (!fresh.length) return { decided: 0, taken: 0 };

  // Reputation for every fresh launch in ONE query. The correlated condition
  // `settledAt < that launch's own first swap` is what keeps it point-in-time;
  // computing it per launch would be correct but thousands of round trips.
  const repRows = await query(`
    WITH fresh(launch, creator, first_swap) AS (VALUES ${fresh
      .map((f) => `(${q(f.launch)},${q(f.creator)},${n(f.first_swap)}::bigint)`)
      .join(",")})
    SELECT f.launch AS launch,
           count(ps.launch_id) AS launches,
           count(ps.launch_id) FILTER (WHERE ps.won) AS wins
    FROM fresh f
    LEFT JOIN paper_settled ps
      ON ps.creator = f.creator AND ps."settledAt" < f.first_swap
    GROUP BY f.launch
  `);
  const repBy = new Map(repRows.map((r) => [r.launch, r]));

  const firstBlocks = new Map(
    (
      await query(`
      SELECT s.launch_id AS launch, min(s."blockNumber") AS fb
      FROM "Swap" s JOIN "Launch" l ON l.id = s.launch_id
      WHERE s.launch_id IN (${fresh.map((f) => q(f.launch)).join(",")}) AND l.pool_id = s.pool_id
      GROUP BY s.launch_id
    `)
    ).map((r) => [r.launch, n(r.fb)]),
  );

  // Early buyers and their USD for every fresh launch, from the entry window.
  const tapes = await swapsForMany(fresh.map((f) => f.launch), { maxPerLaunch: 300 });
  const earlyOf = new Map();
  for (const f of fresh) {
    const sw = tapes.get(f.launch) || [];
    if (!sw.length) continue;
    const fb = sw[0].block;
    const usdBy = new Map();
    const order = [];
    const n3 = [];
    let n3Block = null;
    for (const s2 of sw) {
      if (!s2.isBuy) continue;
      if (n3.length < 3 && !n3.includes(s2.origin)) {
        n3.push(s2.origin);
        if (n3.length === 3) n3Block = s2.block;
      }
      if (s2.block > fb + ENTRY_BLOCK_OFFSET) continue;
      if (!usdBy.has(s2.origin)) order.push(s2.origin);
      usdBy.set(s2.origin, (usdBy.get(s2.origin) || 0) + s2.usd);
    }
    earlyOf.set(f.launch, { fb, usdBy, order, n3, n3Block });
  }

  /**
   * Wallet reputation for every (launch, wallet) pair in one query.
   *
   * The `ps."settledAt" < f.first_swap` condition is per launch, so a wallet's
   * record is evaluated separately against each launch's own clock. Doing this
   * with one global wallet table would leak: a wallet that won at 14:00 must
   * not be "proven" for a launch that started at 13:00.
   */
  const pairs = [];
  for (const f of fresh) {
    const e = earlyOf.get(f.launch);
    if (!e) continue;
    for (const w of new Set([...e.order, ...e.n3]))
      pairs.push(`(${q(f.launch)},${q(w)},${n(f.first_swap)}::bigint)`);
  }

  /**
   * Funder reputation for every fresh launch, same discipline as wallet
   * reputation above: the funder is resolved as of THIS launch's first swap,
   * and its win rate is read from `paper_settled_funder` joined against
   * settlements strictly before that instant.
   */
  const walletsForFunder = new Set();
  for (const f of fresh) {
    walletsForFunder.add(f.creator);
    for (const w of earlyOf.get(f.launch)?.order ?? []) walletsForFunder.add(w);
  }
  const fundHist = await lastFunderBefore([...walletsForFunder]);
  const funderOfLaunch = new Map();
  const funderPairs = [];
  for (const f of fresh) {
    const e = earlyOf.get(f.launch);
    const ts = n(f.first_swap);
    const funderSet = new Set();
    const cf = funderAt(fundHist, f.creator, ts);
    if (cf) funderSet.add(cf);
    for (const w of e?.order ?? []) {
      const bf = funderAt(fundHist, w, ts);
      if (bf) funderSet.add(bf);
    }
    funderOfLaunch.set(f.launch, funderSet);
    for (const fd of funderSet) funderPairs.push(`(${q(f.launch)},${q(fd)},${ts}::bigint)`);
  }
  const funderRep = new Map();
  for (let i = 0; i < funderPairs.length; i += 2000) {
    const chunk = funderPairs.slice(i, i + 2000);
    if (!chunk.length) break;
    const rs = await query(`
      WITH pr(launch, funder, first_swap) AS (VALUES ${chunk.join(",")})
      SELECT pr.launch AS launch, pr.funder AS funder,
             count(sf.launch_id) AS launches,
             count(sf.launch_id) FILTER (WHERE ps.won) AS wins
      FROM pr
      LEFT JOIN paper_settled_funder sf ON sf.funder = pr.funder
      LEFT JOIN paper_settled ps
        ON ps.launch_id = sf.launch_id AND ps."settledAt" < pr.first_swap
      GROUP BY 1,2
    `);
    for (const r of rs) funderRep.set(`${r.launch}|${r.funder}`, { launches: n(r.launches), wins: n(r.wins) });
  }
  const fRate = (launch, fd) => {
    const e = funderRep.get(`${launch}|${fd}`);
    return e && e.launches > 0 ? e.wins / e.launches : 0;
  };

  const walletRep = new Map();
  for (let i = 0; i < pairs.length; i += 2000) {
    const chunk = pairs.slice(i, i + 2000);
    if (!chunk.length) break;
    const rs = await query(`
      WITH pr(launch, wallet, first_swap) AS (VALUES ${chunk.join(",")})
      SELECT pr.launch AS launch, pr.wallet AS wallet,
             count(ps.launch_id) AS early,
             count(ps.launch_id) FILTER (WHERE ps.won) AS wins
      FROM pr
      LEFT JOIN paper_settled_buyer sb ON sb.wallet = pr.wallet
      LEFT JOIN paper_settled ps
        ON ps.launch_id = sb.launch_id AND ps."settledAt" < pr.first_swap
      GROUP BY 1,2
    `);
    for (const r of rs) walletRep.set(`${r.launch}|${r.wallet}`, { early: n(r.early), wins: n(r.wins) });
  }
  const wRate = (launch, w) => {
    const e = walletRep.get(`${launch}|${w}`);
    return e && e.early > 0 ? e.wins / e.early : 0;
  };

  let taken = 0;
  const rows = [];
  for (const f of fresh) {
    const firstSwapAt = n(f.first_swap);
    const rep = repBy.get(f.launch);
    const priorLaunches = n(rep?.launches);
    const priorWins = n(rep?.wins);
    const rate = priorLaunches > 0 ? priorWins / priorLaunches : 0;
    const firstBlock = firstBlocks.has(f.launch) ? firstBlocks.get(f.launch) : null;
    const e = earlyOf.get(f.launch) || { usdBy: new Map(), order: [], n3: [], n3Block: null };

    const rates = e.order.map((w) => wRate(f.launch, w));
    const totalUsd = [...e.usdBy.values()].reduce((a, b) => a + b, 0);
    const smartUsd = e.order
      .filter((w) => wRate(f.launch, w) >= PROVEN_RATE)
      .reduce((a, w) => a + (e.usdBy.get(w) || 0), 0);
    const rates3 = e.n3.map((w) => wRate(f.launch, w));

    const feat = {
      creatorLaunches: priorLaunches,
      creatorWins: priorWins,
      creatorRate: rate,
      creatorRateShrunk:
        priorLaunches > 0 ? (priorWins + SHRINK_PRIOR * SHRINK_K) / (priorLaunches + SHRINK_K) : SHRINK_PRIOR,
      bestBuyerRate: rates.length ? Math.max(...rates) : 0,
      smartMoneyShareUsd: totalUsd > 0 ? smartUsd / totalUsd : 0,
      best3BuyerRate: rates3.length ? Math.max(...rates3) : 0,
      n3Reached: e.n3.length === 3 ? 1 : 0,
      n3Block: e.n3Block,
      funderBestWinRate: [...(funderOfLaunch.get(f.launch) ?? [])].reduce(
        (best, fd) => Math.max(best, fRate(f.launch, fd)),
        0,
      ),
    };

    // One decision row per strategy — including the rejections.
    for (const st of STRATEGIES) {
      const score = st.score(feat);
      const take = Number.isFinite(score) && score >= st.threshold;
      if (take) taken += 1;
      const reason = take
        ? `${st.id} score ${score.toFixed(3)} >= ${st.threshold}`
        : `${st.id} score ${Number.isFinite(score) ? score.toFixed(3) : "n/a"} < ${st.threshold}`;
      rows.push(
        `(${q(st.id)},${q(f.launch)},${q(f.creator)},${q(f.symbol || "")},${n(f.created)},${firstSwapAt},` +
          `${firstBlock === null ? "NULL" : firstBlock},${priorLaunches},${priorWins},${rate},` +
          `${q(take ? "TAKEN" : "REJECTED")},${q(reason)},${now},` +
          `${firstBlock === null ? "NULL" : (st.signalBlock ?? DEFAULT_SIGNAL_BLOCK)(feat, firstBlock)},` +
          `${Number.isFinite(score) ? score : "NULL"})`,
      );
    }
  }

  for (let i = 0; i < rows.length; i += 500) {
    await psql(`
      INSERT INTO paper_decision (strategy, launch_id, creator, symbol, "createdAtTimestamp",
        "firstSwapAtTimestamp", "firstSwapBlock", "creatorPriorLaunches", "creatorPriorWins",
        "creatorWinRate", decision, reason, "decidedAt", "signalBlock", score)
      VALUES ${rows.slice(i, i + 500).join(",")} ON CONFLICT (strategy, launch_id) DO NOTHING;
    `);
  }
  return { decided: rows.length, taken };
}

// --- manage: open and close paper positions ---------------------------------

/** Open positions for TAKEN decisions that do not have one yet. */
async function openPositions() {
  const now = await tapeNow();
  const todo = await query(`
    SELECT d.strategy AS strategy, d.launch_id AS launch, d.creator, d.symbol,
           d."firstSwapBlock" AS fb, d."signalBlock" AS sb,
           d."firstSwapAtTimestamp" AS fs, d."createdAtTimestamp" AS created
    FROM paper_decision d
    LEFT JOIN paper_position p ON p.launch_id = d.launch_id AND p.strategy = d.strategy
    WHERE d.decision = 'TAKEN' AND p.launch_id IS NULL AND d."firstSwapBlock" IS NOT NULL
    LIMIT 2000
  `);
  let opened = 0;
  const ids = [...new Set(todo.map((t) => t.launch))];
  const tapes = await swapsForMany(ids, { maxPerLaunch: 300 });
  const infos = await poolInfoForMany(ids);

  for (const t of todo) {
    const swaps = tapes.get(t.launch);
    if (!swaps || !swaps.length) continue;
    const fb = n(t.fb);
    // Entry is after the block at which THIS strategy's signal resolved, which
    // for the buyer signal is later than the shared entry block.
    const sb = t.sb === "" || t.sb == null ? fb + ENTRY_BLOCK_OFFSET : n(t.sb);
    const entry = swaps.find((s) => s.block > sb);

    if (!entry) {
      // No print yet. Only give up once the horizon has passed — otherwise we
      // would abandon a position that simply has not had its next trade yet.
      if (n(t.fs) + HORIZON_S < now) {
        await psql(`INSERT INTO paper_position (strategy, launch_id, creator, symbol, "sizeUsd", status, "openedAt")
          VALUES (${q(t.strategy)},${q(t.launch)},${q(t.creator)},${q(t.symbol || "")},${SIZE_USD},'NO_FILL',${now})
          ON CONFLICT (strategy, launch_id) DO NOTHING;`);
      }
      continue;
    }

    const o = infos.get(t.launch);
    if (!o) continue;
    const usdPerQuote = entry.quote > 0 ? entry.usd / entry.quote : 0;
    if (!(usdPerQuote > 0)) continue;

    const fill = simulateFill(
      { sqrtPriceX96: entry.sqrtPriceX96, liquidity: entry.liquidity, feePips: entry.feePips },
      o,
      "buy",
      { sizeQuote: SIZE_USD / usdPerQuote },
    );
    if (!fill.filled) {
      await psql(`INSERT INTO paper_position (strategy, launch_id, creator, symbol, "sizeUsd", status, "exitReason", "openedAt")
        VALUES (${q(t.strategy)},${q(t.launch)},${q(t.creator)},${q(t.symbol || "")},${SIZE_USD},'NO_FILL',${q(fill.fillReason)},${now})
        ON CONFLICT (strategy, launch_id) DO NOTHING;`);
      continue;
    }

    const spot = spotFromSqrt(entry.sqrtPriceX96, o);
    await psql(`
      INSERT INTO paper_position (strategy, launch_id, creator, symbol, "sizeUsd", "entryBlock", "entryTs",
        "entryPrice", "entryImpactBps", "feeBpsPerSide", "tokensHeld", "entryLatencyS",
        "signalLatencyS", "runningHigh", status, "maxDrawdown", "openedAt",
        "entrySqrtBefore", "entrySqrtAfter")
      VALUES (${q(t.strategy)},${q(t.launch)},${q(t.creator)},${q(t.symbol || "")},${SIZE_USD},${entry.block},${entry.ts},
        ${fill.avgPrice},${fill.impactBps},${entry.feePips / 100},${fill.amountOut},
        ${entry.ts - n(t.fs)},${entry.ts - n(t.created)},${spot},'OPEN',0,${now},
        ${q(entry.sqrtPriceX96.toString())},${q(fill.endSqrtPriceX96.toString())})
      ON CONFLICT (strategy, launch_id) DO NOTHING;`);
    opened += 1;
  }
  return opened;
}

/** Advance open positions: update running high, apply the stop or the horizon. */
async function manage() {
  const now = await tapeNow();
  const open = await query(`
    SELECT strategy AS strategy, launch_id AS launch, "entryBlock" AS eb, "entryTs" AS ets, "entryPrice" AS epx,
           "tokensHeld" AS tokens, "runningHigh" AS high, "sizeUsd" AS size, "maxDrawdown" AS mdd,
           "entrySqrtBefore" AS sqrt_before, "entrySqrtAfter" AS sqrt_after
    FROM paper_position WHERE status='OPEN'
  `);
  let closed = 0;
  const ids = [...new Set(open.map((p) => p.launch))];
  const tapes = await swapsForMany(ids, { withinS: LABEL_HORIZON_S + HORIZON_S, maxPerLaunch: 4000 });
  const infos = await poolInfoForMany(ids);

  for (const p of open) {
    const o = infos.get(p.launch);
    const swaps = tapes.get(p.launch) || [];
    if (!o) continue;
    const entryTs = n(p.ets);
    const deadline = entryTs + HORIZON_S;

    let high = n(p.high);
    let mdd = n(p.mdd);
    let exit = null;

    for (const s of swaps) {
      if (s.block <= n(p.eb)) continue;
      if (s.ts > deadline) break;
      const px = spotFromSqrt(s.sqrtPriceX96, o);
      if (!(px > 0)) continue;
      if (px > high) high = px;
      const dd = high > 0 ? 1 - px / high : 0;
      if (dd > mdd) mdd = dd;
      if (dd >= DRAWDOWN_STOP) {
        exit = { swap: s, reason: "drawdown" };
        break;
      }
    }

    // Horizon reached with no stop: exit on the last print inside the window.
    // If nothing printed at all, we are NOT stuck — the pool still holds
    // liquidity, so the position is unwound against the entry print's own
    // state. Booking that as a total loss (as this did before) charges -100%
    // for the market simply having gone quiet.
    if (!exit && now > deadline) {
      let last = null;
      for (const s of swaps) {
        if (s.block <= n(p.eb)) continue;
        if (s.ts > deadline) break;
        last = s;
      }
      const entrySwap = swaps.find((s) => s.block === n(p.eb)) || swaps[0];
      exit = last
        ? { swap: last, reason: "horizon" }
        : { swap: entrySwap, reason: "unwound_no_print" };
    }

    if (!exit) {
      await psql(`UPDATE paper_position SET "runningHigh"=${high}, "maxDrawdown"=${mdd}
                  WHERE launch_id=${q(p.launch)} AND strategy=${q(p.strategy)};`);
      continue;
    }

    let netUsd;
    let exitPrice = null;
    let exitBlock = null;
    let exitTs = null;

    if (exit.swap) {
      const s = exit.swap;
      const usdPerQuote = s.quote > 0 ? s.usd / s.quote : 0;

      // Displace the observed exit state by our own entry impact, so the buy
      // and the unwind meet on the same curve.
      const before = big(p.sqrt_before);
      const after = big(p.sqrt_after);
      const sqrtExit =
        before > 0n && after > 0n ? (s.sqrtPriceX96 * after) / before : s.sqrtPriceX96;

      const sell = simulateFill(
        { sqrtPriceX96: sqrtExit, liquidity: s.liquidity, feePips: s.feePips },
        o,
        "sell",
        { sizeTokens: n(p.tokens) },
      );
      if (sell.filled && usdPerQuote > 0) {
        netUsd = sell.amountOut * usdPerQuote - n(p.size) - GAS_USD;
        exitPrice = sell.avgPrice;
        exitBlock = s.block;
        exitTs = s.ts;
      } else {
        // Genuinely unsellable at this size. Recorded and excluded rather than
        // booked at -100%, which would be a capacity finding disguised as a
        // return.
        await psql(`UPDATE paper_position SET status='UNSELLABLE',
          "exitReason"=${q(`exit_${sell.fillReason || "failed"}`)},
          "runningHigh"=${high}, "maxDrawdown"=${mdd}, "closedAt"=${now}
          WHERE launch_id=${q(p.launch)} AND strategy=${q(p.strategy)};`);
        closed += 1;
        continue;
      }
    } else {
      netUsd = -n(p.size);
    }

    await psql(`UPDATE paper_position SET status='CLOSED',
      "exitBlock"=${exitBlock ?? "NULL"}, "exitTs"=${exitTs ?? "NULL"},
      "exitPrice"=${exitPrice ?? "NULL"}, "exitReason"=${q(exit.reason)},
      "runningHigh"=${high}, "maxDrawdown"=${mdd},
      "netUsd"=${netUsd}, "netReturn"=${netUsd / n(p.size)}, "closedAt"=${now}
      WHERE launch_id=${q(p.launch)} AND strategy=${q(p.strategy)};`);
    closed += 1;
  }
  return closed;
}

// --- reporting --------------------------------------------------------------

/**
 * Paper results against the structure the backtest predicted.
 *
 * Deliberately compares *structure* — hit rate, winsorised mean, median, and
 * the rejected-cohort control — rather than asking whether the headline number
 * was hit. The first question is whether the shape reproduces at all.
 */
async function report() {
  const pos = await query(`
    SELECT strategy, "netReturn" AS r, "exitReason" AS reason,
           "entryLatencyS" AS lat, status
    FROM paper_position WHERE status IN ('CLOSED','NO_FILL','UNSELLABLE')
  `);
  const dec = await query(`
    SELECT strategy, decision, count(*) AS n FROM paper_decision GROUP BY 1,2
  `);
  /**
   * Discrimination, computed over EVERY decision joined to the outcome that
   * later settled — taken and rejected alike. This is the reason rejections are
   * stored: it answers "did the filter choose well", which the taken trades
   * alone can never answer.
   */
  const disc = await query(`
    SELECT d.strategy, d.decision, count(*) AS n, count(*) FILTER (WHERE ps.won) AS wins
    FROM paper_decision d JOIN paper_settled ps ON ps.launch_id = d.launch_id
    GROUP BY 1,2
  `);

  const pct = (x) => (Number.isFinite(x) ? `${(100 * x).toFixed(1)}%` : "—");
  const stat = (rs) => {
    const v = rs.map((x) => n(x.r)).sort((a, b) => a - b);
    if (!v.length) return null;
    const med = v.length % 2 ? v[v.length >> 1] : (v[(v.length >> 1) - 1] + v[v.length >> 1]) / 2;
    const k = Math.floor(v.length * 0.05);
    const lo = v[k];
    const hi = v[v.length - 1 - k];
    const w = v.map((x) => (x < lo ? lo : x > hi ? hi : x)).reduce((a, b) => a + b, 0) / v.length;
    return { n: v.length, med, winsor: w, hit: v.filter((x) => x > 0).length / v.length };
  };

  console.log("\n" + "─".repeat(88));
  console.log("Paper trading — entity-intelligence batch (ALL PARAMETERS FROZEN)");
  console.log("─".repeat(88));
  console.log(`  shared: entry after block +${ENTRY_BLOCK_OFFSET} · exit ${100 * DRAWDOWN_STOP}% drawdown or +${HORIZON_S / 3600}h · $${SIZE_USD}\n`);
  console.log("  strategy       taken  closed   hit    winsor    median   |  winner rate: taken vs rejected");
  for (const st of STRATEGIES) {
    const mine = pos.filter((p) => p.strategy === st.id);
    const closed = mine.filter((p) => p.status === "CLOSED");
    const s2 = stat(closed);
    const tk = n(dec.find((d) => d.strategy === st.id && d.decision === "TAKEN")?.n);
    const dT = disc.find((d) => d.strategy === st.id && d.decision === "TAKEN");
    const dR = disc.find((d) => d.strategy === st.id && d.decision === "REJECTED");
    const wr = (d) => (d && n(d.n) ? `${((100 * n(d.wins)) / n(d.n)).toFixed(1)}%` : "—");
    console.log(
      "  " + st.id.padEnd(15) + String(tk).padStart(5) + String(closed.length).padStart(8) +
        (s2 ? pct(s2.hit).padStart(7) + pct(s2.winsor).padStart(10) + pct(s2.med).padStart(10) : "      -         -         -") +
        "   |  " + wr(dT).padStart(6) + " vs " + wr(dR).padStart(6) +
        `  (n=${dT ? dT.n : 0}/${dR ? dR.n : 0})`,
    );
  }
  console.log("\n  Reference — backtest expectation for creatorRate: hit 38.0%, winsor +11.5%, median -1.7%");
  for (const st of STRATEGIES) console.log(`  ${st.id.padEnd(15)} ${st.note}`);

  const anyClosed = pos.filter((p) => p.status === "CLOSED").length;
  if (anyClosed < 30 * STRATEGIES.length)
    console.log(`\n  Only ${anyClosed} closed positions across ${STRATEGIES.length} strategies — too few to judge.`);
  console.log("─".repeat(88) + "\n");
}

// --- entry ------------------------------------------------------------------

async function tick({ verbose = true } = {}) {
  const s = await settle();
  const sc = await scan();
  const o = await openPositions();
  const c = await manage();
  if (verbose)
    console.log(
      `[${new Date().toISOString().slice(11, 19)}] settled ${s} · decided ${sc.decided} (taken ${sc.taken}) · opened ${o} · closed ${c}`,
    );
}

const argv = process.argv.slice(2);
const cmd = argv[0] || "tick";

try {
  if (cmd === "init") {
    await psql(DDL);
    console.log("paper tables ready");
  } else if (cmd === "tick") {
    await psql(DDL);
    await tick();
  } else if (cmd === "run") {
    await psql(DDL);
    console.log(`polling every ${POLL_MS / 1000}s — ctrl-c to stop`);
    for (;;) {
      try {
        await tick();
      } catch (e) {
        console.error(`tick failed: ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } else if (cmd === "report") {
    await report();
  } else if (cmd === "replay") {
    // Drain history in passes; each pass settles more launches and therefore
    // grows the whitelist, exactly as it would have grown live.
    await psql(DDL);
    for (let i = 0; i < 40; i++) {
      const before = await query(`SELECT count(*) AS n FROM paper_decision`);
      await tick({ verbose: true });
      const after = await query(`SELECT count(*) AS n FROM paper_decision`);
      if (n(after[0].n) === n(before[0].n) && i > 0) break;
    }
    await report();
  } else {
    console.error(`unknown command: ${cmd}\nuse: init | tick | run | report | replay`);
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`\n${err.message}\n`);
  process.exitCode = 1;
}
