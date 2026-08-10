#!/usr/bin/env node
// @ts-nocheck
/**
 * Self-test for the research harness.
 *
 * A backtester is a machine for producing confident numbers. That makes a
 * broken one worse than none at all, because it is persuasive. So before the
 * harness is pointed at real data it is pointed at fixtures where the answer is
 * known, and it has to get them right.
 *
 * Nine checks:
 *
 *   1. Fill simulator is exact.       Reproduces its own arithmetic.
 *   2. Round trip costs fees only.    Buying and unwinding immediately must
 *                                     cost two fees, NOT two impacts. This is
 *                                     the regression guard for the error that
 *                                     pinned every median at minus the cost.
 *   3. Impact grows with size.        A bigger clip must fill worse.
 *   4. Fills are causal.              You cannot be filled at or before the
 *                                     print that triggered you.
 *   5. Censoring is detected.         A horizon past the tape end is unknown,
 *                                     not flat.
 *   6. Null control stays null.       An information-free signal must not pass.
 *   7. Smart-money is chronological.  A wallet's profitability at time T must
 *                                     ignore everything it did after T.
 *
 * Runs with no database.
 */

import { annotateSmartMoney, SMART_PNL_USD } from "./features.ts";
import { prepare, runHypothesis } from "./engine.ts";
import { simulateFill, orientation, spotFromSqrt, Q96, toRaw } from "./fills.ts";
import { tickAtSqrt } from "./ticks.ts";
import { simulatePosition } from "./outcomes.ts";
import { NULL_CONTROL } from "./hypotheses.ts";

// --- fixtures --------------------------------------------------------------

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 1_000_000) / 1_000_000;
  };
}

/**
 * √P for a target token price, with the token as currency1 and an 18-decimal
 * quote. `price` is quote per whole token, so the raw reserve ratio is 1/price
 * and √P = sqrt(1/price)·2^96.
 *
 * Built through a 1e9 intermediate because 2^96 does not survive a float
 * multiply intact.
 */
function sqrtForPrice(price) {
  const s = Math.sqrt(1 / price);
  return (BigInt(Math.round(s * 1e9)) * Q96) / 1_000_000_000n;
}

/**
 * Liquidity `L` for a pool holding `quoteDepth` whole quote units at `price`.
 *
 * `L` is sqrt(x·y) in raw units, NOT a token count — a distinction worth
 * stating because getting it wrong by the ~6 orders of magnitude between them
 * produces a fixture pool so deep that every fill comes back at the fee floor
 * and any test of impact passes without testing anything.
 *
 *   x_raw = L · 2^96 / √P   ⟹   L = x_raw · √P / 2^96
 */
function liquidityForDepth(price, quoteDepth) {
  return (toRaw(quoteDepth, 18) * sqrtForPrice(price)) / Q96;
}

/** A pool state holding `quoteDepth` whole quote units of the quote asset. */
function poolState(price, { quoteDepth = 2, feePips = 3000, usdPerQuote = 2000 } = {}) {
  return {
    sqrtPriceX96: sqrtForPrice(price),
    liquidity: liquidityForDepth(price, quoteDepth),
    feePips,
    ts: 0,
    block: 0,
    usdPerQuote,
  };
}

const TOKEN_ORIENTATION = { tokenIsC1: true, tokenDecimals: 18, quoteDecimals: 18 };

/**
 * Build a synthetic launch with full pool state on every swap.
 *
 * `winner` launches get a buyer-acceleration burst at minute 5 followed by a
 * price expansion; losers drift on noise. Pool state is derived from the price
 * path so the fill simulator has something coherent to work against.
 */
function makeLaunch(id, { winner, t0, rand }) {
  const swaps = [];
  let price = 0.001;
  let block = 1;

  for (let minute = 0; minute < 90; minute++) {
    const ts = t0 + minute * 60;
    const burst = winner && minute >= 5 && minute <= 8;
    const nTrades = burst ? 14 : 2 + Math.floor(rand() * 3);

    for (let i = 0; i < nTrades; i++) {
      const isBuy = burst ? rand() < 0.85 : rand() < 0.5;
      const origin = `0xw${Math.floor(rand() * (burst ? 400 : 40))}`;
      const usd = 40 + rand() * 120;
      swaps.push({
        ts: ts + i * 3,
        block: block++,
        logIndex: i,
        origin,
        isBuy,
        usd,
        tokens: usd / price,
        quote: usd / 2000,
        price,
        sqrtPriceX96: sqrtForPrice(price),
        liquidity: liquidityForDepth(price, 5),
        feePips: 3000,
      });
      if (winner && minute > 8) price *= 1 + 0.004 * (rand() < 0.62 ? 1 : -1);
      else price *= 1 + 0.002 * (rand() < 0.5 ? 1 : -1);
    }
  }

  return {
    launch: id,
    token: id,
    symbol: winner ? "WIN" : "LOSE",
    path: "INSTANT",
    status: "LIVE",
    creator: `0xc${id}`,
    createdAt: t0 - 60,
    tradeableAt: t0,
    firstSwapAt: t0,
    blocksToFirstSwap: 10,
    decimals: 18,
    poolFeeStatic: 3000,
    tickSpacing: 60,
    hooks: "",
    tokenIsCurrency: 1,
    isNativeQuote: true,
    initialLiquidityUsd: 10_000,
    poolCreatedAt: t0 - 60,
    hasAuction: false,
    // Far past every horizon, so fixtures are never accidentally censored.
    tapeEndTs: t0 + 90 * 86_400,
    swaps,
    bids: [],
    preTrade: [],
    altPools: [],
  };
}

/** A cohort with a planted edge: 40% winners, spread across a year of launch times. */
export function syntheticTimelines({ n = 300, winnerRate = 0.4, seed = 7 } = {}) {
  const rand = rng(seed);
  const timelines = new Map();
  const base = 1_700_000_000;
  for (let i = 0; i < n; i++) {
    const winner = rand() < winnerRate;
    const t0 = base + i * 86_400;
    const id = `0xlaunch${String(i).padStart(4, "0")}`;
    timelines.set(id, makeLaunch(id, { winner, t0, rand }));
  }
  return timelines;
}

// --- the checks ------------------------------------------------------------

/** 1. The simulator's own arithmetic: spot derived from √P must invert cleanly. */
function checkSpotMath() {
  const price = 0.00042;
  const spot = spotFromSqrt(sqrtForPrice(price), TOKEN_ORIENTATION);
  const errBps = Math.abs(spot / price - 1) * 10_000;
  return {
    name: "spot price round-trips through sqrtPriceX96",
    ok: errBps < 1,
    detail: `${price} → ${spot.toPrecision(6)} (${errBps.toFixed(3)} bps)`,
  };
}

/**
 * 2. THE regression guard.
 *
 * Buy and immediately unwind against the state your own buy created. In a
 * concentrated-liquidity pool that costs two fees and nothing else — your
 * impact is recovered on the way back down. If this ever reports a cost near
 * 2x the fee PLUS 2x the impact, the exit is being priced against an
 * undisplaced pool and every net return in the project is too negative by
 * hundreds of basis points.
 */
function checkRoundTripCostsFeesOnly() {
  const state = poolState(0.001, { feePips: 3000 });
  const o = TOKEN_ORIENTATION;
  const sizeQuote = 0.05;

  const buy = simulateFill(state, o, "buy", { sizeQuote });
  const after = { ...state, sqrtPriceX96: buy.endSqrtPriceX96 };
  const sell = simulateFill(after, o, "sell", { sizeTokens: buy.amountOut });

  const costBps = (1 - sell.amountOut / sizeQuote) * 10_000;
  const twoFees = 2 * (3000 / 100);
  const ok = buy.filled && sell.filled && Math.abs(costBps - twoFees) < 5;
  return {
    name: "instant round trip costs two fees, not two impacts",
    ok,
    detail: `cost ${costBps.toFixed(1)} bps vs ${twoFees.toFixed(1)} bps of fee ` +
      `(entry impact was ${buy.impactBps?.toFixed(1)} bps and must not be charged)`,
  };
}

/**
 * 3. Bigger clips must fill worse, and visibly so.
 *
 * Deliberately run against a THIN pool. Against a deep one every rung comes
 * back at the fee floor and the check passes without demonstrating anything —
 * the point is to see impact actually scale, so the pool is sized such that the
 * largest rung pays several times the smallest.
 */
function checkImpactGrowsWithSize() {
  const state = poolState(0.001, { quoteDepth: 2 });
  const o = TOKEN_ORIENTATION;
  const impacts = [0.001, 0.01, 0.05, 0.2].map(
    (q) => simulateFill(state, o, "buy", { sizeQuote: q }).impactBps,
  );
  const monotone = impacts.every((x, i) => i === 0 || x > impacts[i - 1]);
  // The spread has to be large enough that we are measuring impact and not
  // floating-point noise on top of a constant fee.
  const spread = impacts[impacts.length - 1] - impacts[0];
  return {
    name: "price impact increases with size, and the test can see it",
    ok: monotone && spread > 50,
    detail: `${impacts.map((x) => x.toFixed(1) + "bps").join(" < ")}  (spread ${spread.toFixed(0)} bps)`,
  };
}

/**
 * 3b. Cross-tick regression guard.
 *
 * Given a tick map describing ONE wide range, walking ticks must reproduce the
 * single-range answer bit for bit. The in-range path is what validates at 0 bps
 * against 245,000 real swaps, so if adding the tick walk perturbs it at all, the
 * validation no longer covers the code that actually runs.
 */
function checkTickWalkMatchesInRange() {
  const state = poolState(0.001, { quoteDepth: 2 });
  const o = TOKEN_ORIENTATION;
  const L = state.liquidity;

  // One range spanning everything: no boundary is ever crossed.
  const wideMap = {
    ticks: [
      { tick: -887000, liquidityNet: L },
      { tick: 887000, liquidityNet: -L },
    ],
  };

  const plain = simulateFill(state, o, "buy", { sizeQuote: 0.02 });
  const walked = simulateFill({ ...state, tickMap: wideMap }, o, "buy", { sizeQuote: 0.02 });

  const ok =
    plain.filled &&
    walked.filled &&
    plain.endSqrtPriceX96 === walked.endSqrtPriceX96 &&
    Math.abs(walked.amountOut / plain.amountOut - 1) < 1e-12;
  return {
    name: "tick walk reproduces the in-range fill exactly",
    ok,
    detail: ok
      ? `identical end price and output across a single wide range (${walked.crossedTicks} ticks crossed)`
      : `diverged: ${plain.amountOut} vs ${walked.amountOut}`,
  };
}

/**
 * 3c. Crossing into thinner liquidity must fill worse.
 *
 * The whole point of the map: beyond the active range the book may be thinner,
 * and a trade that walks into it should get a worse average price than the
 * constant-liquidity assumption predicts. If this came back equal or better,
 * the walk would be ignoring the liquidity change it exists to model.
 */
function checkThinnerBeyondFillsWorse() {
  const state = poolState(0.001, { quoteDepth: 2 });
  const o = TOKEN_ORIENTATION;
  const L = state.liquidity;
  const here = tickAtSqrt(state.sqrtPriceX96);

  // A buy is zeroForOne here, so price falls: put the cliff just below.
  const cliff = here - 200;
  const thinning = {
    ticks: [
      { tick: -887000, liquidityNet: L / 8n },
      { tick: cliff, liquidityNet: L - L / 8n },
      { tick: 887000, liquidityNet: -L },
    ],
  };

  // Baseline is the SAME size against a map where liquidity does not change.
  // Comparing against the un-mapped path instead would compare against a fill
  // the in-range guard refuses outright, which measures nothing.
  const uniform = {
    ticks: [
      { tick: -887000, liquidityNet: L },
      { tick: 887000, liquidityNet: -L },
    ],
  };

  const size = 0.5; // large enough to walk past the cliff
  const flat = simulateFill({ ...state, tickMap: uniform }, o, "buy", { sizeQuote: size });
  const thin = simulateFill({ ...state, tickMap: thinning }, o, "buy", { sizeQuote: size });

  if (!thin.filled) {
    return {
      name: "crossing into thinner liquidity fills worse",
      ok: thin.fillReason === "EXCEEDS_POOL" && flat.filled,
      detail: `refused as ${thin.fillReason} — the thin side genuinely cannot absorb it, ` +
        `while the same size fills against uniform liquidity`,
    };
  }
  const ok = flat.filled && thin.amountOut < flat.amountOut && thin.crossedTicks > 0;
  return {
    name: "crossing into thinner liquidity fills worse",
    ok,
    detail:
      `${thin.crossedTicks} tick(s) crossed; got ${thin.amountOut.toPrecision(6)} tokens ` +
      `vs ${flat.amountOut.toPrecision(6)} against uniform liquidity`,
  };
}

/**
 * 4. Causality. Entry must come from a print strictly after the trigger.
 * If this ever passes with `>=`, every backtest above it is fiction.
 */
function checkFillIsCausal() {
  const t0 = 1_700_000_000;
  const mk = (ts, block, price) => ({
    ts, block, logIndex: 0, origin: "0xa", isBuy: true,
    usd: 100, tokens: 100 / price, quote: 0.05, price,
    sqrtPriceX96: sqrtForPrice(price), liquidity: liquidityForDepth(price, 5), feePips: 3000,
  });
  const tl = {
    launch: "0xcausal", firstSwapAt: t0, decimals: 18, tokenIsCurrency: 1,
    tapeEndTs: t0 + 86_400,
    swaps: [mk(t0, 1, 0.1), mk(t0 + 60, 2, 0.2), mk(t0 + 120, 3, 0.4)],
  };
  // Trigger exactly on the second print: the fill must come from the third.
  const pos = simulatePosition(tl, t0 + 60, 3600, 100);
  const ok = pos.filled && pos.entryTs === t0 + 120;
  return {
    name: "fill is strictly after the trigger",
    ok,
    detail: ok ? "filled on the next print, not the triggering one" : `filled at ${pos.entryTs - t0}s (expected 120s)`,
  };
}

/**
 * 5. Censoring. A horizon running past the end of the indexed tape has an
 * unknown outcome and must be refused, not silently exited at the last print.
 */
function checkCensoringIsDetected() {
  const t0 = 1_700_000_000;
  const mk = (ts, block) => ({
    ts, block, logIndex: 0, origin: "0xa", isBuy: true,
    usd: 100, tokens: 1000, quote: 0.05, price: 0.1,
    sqrtPriceX96: sqrtForPrice(0.1), liquidity: liquidityForDepth(0.1, 5), feePips: 3000,
  });
  const tl = {
    launch: "0xcensor", firstSwapAt: t0, decimals: 18, tokenIsCurrency: 1,
    // Tape ends one hour in; a 24-hour horizon cannot be observed.
    tapeEndTs: t0 + 3600,
    swaps: [mk(t0, 1), mk(t0 + 60, 2)],
  };
  const short = simulatePosition(tl, t0, 600, 100);
  const long = simulatePosition(tl, t0, 86_400, 100);
  const ok = short.filled && !long.filled && long.censored === true;
  return {
    name: "horizon past the tape end is censored, not flat",
    ok,
    detail: `10m horizon ${short.filled ? "filled" : "refused"}, ` +
      `24h horizon ${long.censored ? "correctly marked CENSORED" : "NOT censored — bug"}`,
  };
}

/** 6. The information-free control must never pass. */
function checkNullStaysNull(timelines) {
  const r = runHypothesis(NULL_CONTROL, timelines);
  const bad = r.results.filter((x) => x.holdout.verdict === "TRADEABLE" || x.train.verdict === "TRADEABLE");
  return {
    name: "null control never reports TRADEABLE",
    ok: bad.length === 0,
    detail: bad.length
      ? `reported TRADEABLE at ${bad.map((b) => b.horizon).join(", ")}`
      : "did not pass at any horizon",
  };
}

/**
 * 7. Chronology. A wallet that makes all its money late must NOT be labelled
 * profitable early. This is the check that catches a `wallet_pnl` join sneaking
 * back in.
 */
function checkSmartMoneyIsChronological() {
  const t0 = 1_700_000_000;
  const timelines = new Map();
  const mk = (ts, block, origin, isBuy, usd, tokens, price) => ({
    ts, block, logIndex: 0, origin, isBuy, usd, tokens, quote: usd / 2000, price,
    sqrtPriceX96: sqrtForPrice(price), liquidity: liquidityForDepth(price, 5), feePips: 3000,
  });

  timelines.set("0xtokA", {
    launch: "0xtokA", firstSwapAt: t0, createdAt: t0, decimals: 18, tokenIsCurrency: 1,
    tapeEndTs: t0 + 86_400, bids: [], preTrade: [], altPools: [],
    swaps: [
      // The wallet buys cheap, then sells much later for a large profit.
      mk(t0, 1, "0xlate", true, 100, 1_000_000, 0.0001),
      mk(t0 + 10_000, 2, "0xlate", false, 50_000, 1_000_000, 0.05),
    ],
  });
  timelines.set("0xtokB", {
    launch: "0xtokB", firstSwapAt: t0 + 20_000, createdAt: t0 + 20_000, decimals: 18, tokenIsCurrency: 1,
    tapeEndTs: t0 + 86_400, bids: [], preTrade: [], altPools: [],
    // A later launch the same wallet buys into, AFTER it became profitable.
    swaps: [mk(t0 + 20_000, 3, "0xlate", true, 100, 1000, 0.1)],
  });

  annotateSmartMoney(timelines);

  const early = timelines.get("0xtokA").swaps[0].priorRealizedPnl;
  const later = timelines.get("0xtokB").swaps[0].priorRealizedPnl;
  const ok = early === 0 && later >= SMART_PNL_USD;
  return {
    name: "smart-money label is point-in-time",
    ok,
    detail: `prior PnL was $${early.toFixed(0)} at the first buy and $${later.toFixed(0)} at the later one`,
  };
}

// --- runner ----------------------------------------------------------------

export async function runSelftest() {
  console.log("\nResearch harness self-test (no database required)\n" + "─".repeat(70));

  const timelines = syntheticTimelines();
  prepare(timelines);

  const checks = [
    checkSpotMath(),
    checkRoundTripCostsFeesOnly(),
    checkImpactGrowsWithSize(),
    checkTickWalkMatchesInRange(),
    checkThinnerBeyondFillsWorse(),
    checkFillIsCausal(),
    checkCensoringIsDetected(),
    checkNullStaysNull(timelines),
    checkSmartMoneyIsChronological(),
  ];

  let failed = 0;
  for (const c of checks) {
    if (!c.ok) failed += 1;
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}\n      ${c.detail}`);
  }

  console.log("─".repeat(70));
  console.log(
    failed === 0
      ? "All checks passed. The simulator reproduces pool math, charges fees rather\n" +
          "than double-counting impact, fills causally, refuses censored horizons, and\n" +
          "labels wallets without reading the future.\n"
      : `${failed} check(s) failed — do not trust any output from this harness yet.\n`,
  );
  return failed === 0;
}
