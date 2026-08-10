#!/usr/bin/env node
// @ts-nocheck
/**
 * Outcomes: entry, exit, the size ladder, and capacity (SPEC Parts II, III, VI).
 *
 * Given a trigger instant, this file answers "what would have happened to real
 * money" at every rung of the ladder. Three things it does that the previous
 * harness did not, each of which changes the answer:
 *
 *   1. **Entry and exit are priced separately, against the pool state at their
 *      own instant.** Entry capacity is measured against a pool you chose; exit
 *      capacity is measured against a pool that may have lost half its
 *      liquidity in a token that is down 48%. Pricing the exit at entry-time
 *      state is the single most flattering error available.
 *   2. **Right-censoring is named, not absorbed.** The tape stops at the sync
 *      frontier. A position whose horizon runs past it has an *unknown*
 *      outcome. Exiting it at the last available print and labelling that a
 *      24-hour return silently fills the holdout — which is the newest 30% of
 *      launches and therefore the most truncated — with short-horizon returns.
 *   3. **Fees come from the fill swap's own `Swap.fee`.** The static `Pool.fee`
 *      is an initialize parameter, and on this chain it is not always what gets
 *      charged.
 */

import { simulateFill, orientation, spotFromSqrt } from "./fills.ts";
import { buildTickMap } from "./ticks.ts";

/**
 * Point-in-time tick maps, memoised per (launch, block).
 *
 * Rebuilding the map is a linear pass over the pool's whole ModifyLiquidity
 * history, and every rung of the ladder asks for the same one — so without this
 * the nine-size ladder does the same work nine times.
 *
 * Keyed by block, never by "latest": a map built from events after the trigger
 * would be look-ahead of the most damaging kind, since it would know about a
 * liquidity withdrawal that had not happened yet.
 */
const tickMapCache = new Map();

export function tickMapAt(tl, block, logIndex) {
  // Same coverage gate as B5: a partially-crawled pool yields a map that is
  // missing ranges, and a missing range reads as "no liquidity there" — which
  // would understate capacity rather than overstate it, but is still a
  // measurement of crawl progress rather than of the pool.
  if (!tl.liquidityCovered) return null;
  if (!tl.liquidityEvents || tl.liquidityEvents.length === 0) return null;
  const key = `${tl.launch}|${block}|${logIndex}`;
  let map = tickMapCache.get(key);
  if (map === undefined) {
    map = buildTickMap(tl.liquidityEvents, { untilBlock: block, untilLogIndex: logIndex });
    tickMapCache.set(key, map);
  }
  return map;
}

/** Frozen constants (SPEC Appendix A). */
export const SIZE_LADDER = [1, 5, 10, 25, 50, 100, 250, 500, 1000];
export const BENCHMARK_SIZE_USD = 100;
export const GAS_ROUND_TRIP_USD = Number(process.env.RESEARCH_GAS_USD || 0.02);
export const COST_CEILING_BPS = Number(process.env.RESEARCH_COST_CEILING_BPS || 500);

export const HORIZONS = [
  { label: "5m", seconds: 300 },
  { label: "15m", seconds: 900 },
  { label: "1h", seconds: 3600 },
  { label: "6h", seconds: 21600 },
  { label: "24h", seconds: 86400 },
];

// --- point-in-time pool state ----------------------------------------------

/**
 * Index of the last swap at or before `ts`, or -1.
 *
 * Binary search over `(block, logIndex)` order. Callers must never look past
 * the returned index — that is the whole point-in-time contract, and it is
 * enforced by only ever handing features the prefix.
 */
export function indexAtOrBefore(swaps, ts) {
  let lo = 0;
  let hi = swaps.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (swaps[mid].ts <= ts) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Index of the first swap strictly after `ts`, or -1. */
export function indexAfter(swaps, ts) {
  const i = indexAtOrBefore(swaps, ts);
  return i + 1 < swaps.length ? i + 1 : -1;
}

/**
 * Pool state as left by swap `i`.
 *
 * The v4 Swap event reports √P, liquidity and tick *after* the swap, so this is
 * literally the state the next trader faced.
 */
export function stateAt(swaps, i, tl = null) {
  const s = swaps[i];
  return {
    sqrtPriceX96: s.sqrtPriceX96,
    /**
     * Active liquidity as the pool itself reported it. Deliberately preferred
     * over the reconstruction: the map can be incomplete if the crawl has not
     * reached this block, whereas the swap's own `liquidity` field is ground
     * truth. The map is used only to decide what lies BEYOND this range.
     */
    liquidity: s.liquidity,
    feePips: s.feePips,
    ts: s.ts,
    block: s.block,
    /** USD per whole quote unit, implied by this print. */
    usdPerQuote: s.quote > 0 ? s.usd / s.quote : 0,
    tickMap: tl ? tickMapAt(tl, s.block, s.logIndex) : null,
  };
}

// --- capacity, as a point-in-time feature ----------------------------------

/**
 * Round-trip cost in bps of trading `sizeUsd` against a frozen state.
 *
 * Deliberately measured as an instantaneous round trip — buy and immediately
 * sell back into the state your own buy created. It answers "what does the door
 * cost", separately from "is there anything worth walking through it for".
 */
export function roundTripCostBps(state, o, sizeUsd) {
  if (!(state.usdPerQuote > 0)) return { ok: false, reason: "NO_USD_PRICE" };
  const sizeQuote = sizeUsd / state.usdPerQuote;

  const buy = simulateFill(state, o, "buy", { sizeQuote });
  if (!buy.filled) return { ok: false, reason: buy.fillReason };

  const after = { ...state, sqrtPriceX96: buy.endSqrtPriceX96 };
  const sell = simulateFill(after, o, "sell", { sizeTokens: buy.amountOut });
  if (!sell.filled) return { ok: false, reason: sell.fillReason };

  const proceedsUsd = sell.amountOut * state.usdPerQuote;
  const gasBps = (GAS_ROUND_TRIP_USD / sizeUsd) * 10_000;
  const costBps = (1 - proceedsUsd / sizeUsd) * 10_000 + gasBps;

  return {
    ok: true,
    costBps,
    gasBps,
    entryImpactBps: buy.impactBps,
    exitImpactBps: sell.impactBps,
    feeBpsPerSide: state.feePips / 100,
  };
}

/**
 * Capacity features (SPEC II.3). All computable at trigger time from pool state
 * alone, so they are legitimate live filters and not a post-hoc report.
 *
 *   size_max  — largest ladder rung whose round-trip cost clears the ceiling
 *   size_star — the cheapest rung, where fixed gas and linear impact balance
 *   hurdle    — round-trip cost at the benchmark size
 */
export function capacityFeatures(state, o) {
  let sizeMax = 0;
  let sizeStar = 0;
  let bestCost = Infinity;
  let hurdleBenchmarkBps = NaN;
  let impactBenchmarkBps = NaN;
  const curve = [];

  for (const size of SIZE_LADDER) {
    const r = roundTripCostBps(state, o, size);
    curve.push({ size, ...r });
    if (!r.ok) continue;

    /**
     * Capacity is bounded by ONE-WAY impact, not by the instantaneous round
     * trip.
     *
     * This is a correction to SPEC II.3. An immediate buy-then-unwind recovers
     * its own impact and costs only fees, so round-trip cost *falls* with size
     * once fixed gas is amortised — by that measure $1,000 looks cheaper than
     * $1 and `size_max` is satisfied almost everywhere, which is why it failed
     * as a classifier in A4.
     *
     * What actually limits size is that you do not get to unwind instantly. By
     * the time you exit, other flow has moved the pool and the displacement your
     * entry created is no longer sitting there waiting to be reclaimed. The
     * impact you paid getting IN is therefore the part genuinely at risk, and it
     * is the honest point-in-time bound on how much you can deploy.
     */
    if (r.entryImpactBps <= COST_CEILING_BPS) sizeMax = size;
    if (r.costBps < bestCost) {
      bestCost = r.costBps;
      sizeStar = size;
    }
    if (size === BENCHMARK_SIZE_USD) {
      hurdleBenchmarkBps = r.costBps;
      impactBenchmarkBps = r.entryImpactBps;
    }
  }

  return {
    sizeMax,
    sizeStar,
    minCostBps: Number.isFinite(bestCost) ? bestCost : NaN,
    /** Instantaneous round trip: fees plus gas. What the door costs. */
    hurdleBenchmarkBps,
    /** One-way impact at the benchmark. What size actually costs you. */
    impactBenchmarkBps,
    feeBpsPerSide: state.feePips / 100,
    activeLiquidity: state.liquidity,
    spot: spotFromSqrt(state.sqrtPriceX96, o),
    curve,
  };
}

// --- exit rules (SPEC A2) --------------------------------------------------

/**
 * Where to get out.
 *
 * Each rule returns the swap index to exit at. The unconditional median forward
 * return on this chain is 0.0% with a p25 of −48%, so the mass of the
 * distribution is in the left tail — which makes the exit rule a larger lever
 * than the entry rule, and the reason SPEC ranks A2 above every entry
 * hypothesis.
 */
export const EXIT_RULES = {
  /** Hold to the horizon. The control every other rule must beat. */
  horizon: (swaps, entryIdx, deadline) => {
    let last = entryIdx;
    for (let i = entryIdx + 1; i < swaps.length && swaps[i].ts <= deadline; i++) last = i;
    return { idx: last, reason: "horizon" };
  },

  /** First print `n`% below the running high since entry. */
  drawdown: (n) => (swaps, entryIdx, deadline, o) => {
    let high = spotFromSqrt(swaps[entryIdx].sqrtPriceX96, o);
    let last = entryIdx;
    for (let i = entryIdx + 1; i < swaps.length && swaps[i].ts <= deadline; i++) {
      const p = spotFromSqrt(swaps[i].sqrtPriceX96, o);
      if (p > high) high = p;
      last = i;
      if (high > 0 && p <= high * (1 - n)) return { idx: i, reason: `drawdown_${Math.round(n * 100)}` };
    }
    return { idx: last, reason: "horizon" };
  },

  /**
   * Exit on the first LP withdrawal after entry.
   *
   * The only exit rule driven by something the swap tape cannot show. Measured
   * on this chain, a withdrawal is rare — 5% of launches — but when it happens
   * the median share pulled is **1.00**, i.e. the entire position. It is a rug,
   * not a rebalance, and the median one arrives 25 minutes after first swap.
   *
   * Fires on the first print at or after the withdrawal block, because that is
   * the earliest moment a trade of ours could actually execute. Exiting *at* the
   * withdrawal would assume we front-ran a transaction we only learn about by
   * observing it.
   */
  liquidityPull: (swaps, entryIdx, deadline, o, tl) => {
    /**
     * Fall back to holding, which means scanning to the last print inside the
     * horizon — NOT returning `entryIdx`. Returning the entry index would exit
     * the position at the instant it was opened, so on the ~95% of launches
     * that never see a withdrawal this rule would degenerate into an
     * instantaneous round trip and be compared against hold-to-horizon as if it
     * were a real exit policy.
     */
    const scanHorizon = () => {
      let last = entryIdx;
      for (let i = entryIdx + 1; i < swaps.length && swaps[i].ts <= deadline; i++) last = i;
      return { idx: last, reason: "horizon" };
    };

    const events = tl?.liquidityEvents;
    if (!events || events.length === 0 || !tl.liquidityCovered) return scanHorizon();

    const entry = swaps[entryIdx];
    let pullBlock = Infinity;
    for (const e of events) {
      if (e.liquidityDelta >= 0n) continue;
      if (e.blockNumber < entry.block) continue;
      if (e.blockNumber === entry.block && e.logIndex <= entry.logIndex) continue;
      pullBlock = e.blockNumber;
      break;
    }
    if (pullBlock === Infinity) return scanHorizon();

    let last = entryIdx;
    for (let i = entryIdx + 1; i < swaps.length && swaps[i].ts <= deadline; i++) {
      last = i;
      if (swaps[i].block >= pullBlock) return { idx: i, reason: "liquidity_pull" };
    }
    return { idx: last, reason: "horizon" };
  },

  /**
   * Whichever protective exit fires first: drawdown or LP withdrawal.
   *
   * They catch different failures. A drawdown stop sees price already falling;
   * an LP pull is visible while the position is still up, because the provider
   * leaves at the top. Composing them is the natural rule and costs no extra
   * degrees of freedom — the drawdown threshold is the one already fitted.
   */
  protective: (n) => (swaps, entryIdx, deadline, o, tl) => {
    const dd = EXIT_RULES.drawdown(n)(swaps, entryIdx, deadline, o, tl);
    const lp = EXIT_RULES.liquidityPull(swaps, entryIdx, deadline, o, tl);
    // Earliest wins; a rule that returned "horizon" did not actually fire.
    const ddFired = dd.reason !== "horizon";
    const lpFired = lp.reason !== "horizon";
    if (ddFired && lpFired) return dd.idx <= lp.idx ? dd : lp;
    if (ddFired) return dd;
    if (lpFired) return lp;
    return dd;
  },

  /** First 60s window since entry in which sell count exceeds buy count. */
  flowFlip: (swaps, entryIdx, deadline) => {
    let last = entryIdx;
    let windowStart = swaps[entryIdx].ts;
    let buys = 0;
    let sells = 0;
    for (let i = entryIdx + 1; i < swaps.length && swaps[i].ts <= deadline; i++) {
      last = i;
      if (swaps[i].ts - windowStart >= 60) {
        if (sells > buys && buys + sells >= 3) return { idx: i, reason: "flow_flip" };
        windowStart = swaps[i].ts;
        buys = 0;
        sells = 0;
      }
      if (swaps[i].isBuy) buys += 1;
      else sells += 1;
    }
    return { idx: last, reason: "horizon" };
  },
};

// --- the trade -------------------------------------------------------------

/**
 * Simulate one position at one size, end to end.
 *
 * Causality: entry executes against the state left by the **first swap strictly
 * after the trigger**. Not the trigger print itself — you cannot trade the
 * print that told you to trade — and not the state before it either, which
 * would assume you beat that trader into the block.
 */
export function simulatePosition(
  tl,
  triggerTs,
  horizonSeconds,
  sizeUsd,
  exitRule = EXIT_RULES.horizon,
  { afterBlock = null } = {},
) {
  const swaps = tl.swaps;
  const o = orientation(tl);

  /**
   * Block-based entry, for signals that resolve inside the first few blocks.
   *
   * Time-based entry is useless at this resolution: block timestamps are
   * one-second and ~1.93 blocks share each value, so "enter at the print after
   * timestamp T" can silently skip several blocks. When a signal is known at
   * block N the honest entry is the first print in a block strictly greater
   * than N, which is what this computes.
   */
  let entryIdx;
  if (afterBlock !== null) {
    entryIdx = -1;
    for (let i = 0; i < swaps.length; i++) {
      if (swaps[i].block > afterBlock) {
        entryIdx = i;
        break;
      }
    }
  } else {
    entryIdx = indexAfter(swaps, triggerTs);
  }
  if (entryIdx === -1) return { filled: false, fillReason: "NO_PRINT_AFTER" };

  const entryState = stateAt(swaps, entryIdx, tl);
  if (!(entryState.usdPerQuote > 0)) return { filled: false, fillReason: "NO_USD_PRICE" };

  const deadline = entryState.ts + horizonSeconds;

  /**
   * Censoring check, before any arithmetic.
   *
   * If the horizon runs past the end of the indexed tape, the outcome is not
   * "flat" and it is not "whatever the last print said" — it is unknown. It is
   * reported as censored and excluded from that horizon's statistics.
   */
  if (deadline > tl.tapeEndTs) {
    return { filled: false, fillReason: "CENSORED", censored: true, entryTs: entryState.ts };
  }

  const sizeQuote = sizeUsd / entryState.usdPerQuote;
  const buy = simulateFill(entryState, o, "buy", { sizeQuote });
  if (!buy.filled) return { filled: false, fillReason: buy.fillReason };

  const exit = exitRule(swaps, entryIdx, deadline, o, tl);
  const exitIdx = exit.idx;

  /**
   * Exit against exit-time pool state, displaced by our own entry impact.
   *
   * This correction matters more than any signal in the register, so it is
   * worth being explicit about.
   *
   * Our buy pushed the pool from `entry` to `buy.endSqrtPriceX96`. The tape
   * recorded what happened next *without* us in it. Selling into the raw
   * observed exit state therefore charges us entry impact on the way in and
   * exit impact on the way out, and never gives back the displacement we
   * created — which double-counts impact.
   *
   * That is not conservatism, it is an error, and a large one: at $100 in the
   * median launch pool it is ~460 bps, which is enough to pin every median net
   * return at exactly minus the cost and make every hypothesis look identical.
   *
   * In a concentrated-liquidity pool your own impact is *recoverable*: buy and
   * immediately unwind and you pay two fees, not two impacts. So the exit is
   * priced against the observed exit state scaled by the same displacement our
   * entry caused. When nothing traded in between this reduces exactly to
   * unwinding at the price we created, and the round trip costs fees alone.
   *
   * What remains charged, correctly, is: both fees, gas, the market's own move,
   * and any thinning of liquidity between entry and exit — because the sell is
   * simulated against the exit print's *own* liquidity.
   *
   * The residual assumption is that displacement scales proportionally in
   * sqrt-price space. It is exact when liquidity is unchanged and a first-order
   * approximation otherwise.
   */
  const exitState = stateAt(swaps, exitIdx, tl);
  if (!(exitState.usdPerQuote > 0)) return { filled: false, fillReason: "NO_USD_PRICE" };

  const displacedExit = {
    ...exitState,
    sqrtPriceX96:
      entryState.sqrtPriceX96 > 0n
        ? (exitState.sqrtPriceX96 * buy.endSqrtPriceX96) / entryState.sqrtPriceX96
        : exitState.sqrtPriceX96,
  };

  const sell = simulateFill(displacedExit, o, "sell", { sizeTokens: buy.amountOut });
  if (!sell.filled) {
    // The position could be entered but not exited at this size. That is a real
    // outcome — it is what a capacity limit looks like from the inside — so it
    // is reported rather than dropped.
    return { filled: false, fillReason: `EXIT_${sell.fillReason}`, exitBlocked: true };
  }

  const proceedsUsd = sell.amountOut * exitState.usdPerQuote;
  const netUsd = proceedsUsd - sizeUsd - GAS_ROUND_TRIP_USD;

  /** Exit capacity at exit-time state, for the II.4 diagnostic. */
  const exitCapacity = capacityFeatures(exitState, o).sizeMax;

  return {
    filled: true,
    fillReason: "OK",
    sizeUsd,
    entryTs: entryState.ts,
    exitTs: exitState.ts,
    exitReason: exit.reason,
    entryPrice: buy.avgPrice,
    exitPrice: sell.avgPrice,
    entryImpactBps: buy.impactBps,
    exitImpactBps: sell.impactBps,
    feeBpsPerSide: entryState.feePips / 100,
    proceedsUsd,
    netUsd,
    netReturn: netUsd / sizeUsd,
    /** Gross of costs — the difference between this and netReturn is the hurdle. */
    grossReturn: exitState.usdPerQuote && entryState.usdPerQuote
      ? spotFromSqrt(exitState.sqrtPriceX96, o) / spotFromSqrt(entryState.sqrtPriceX96, o) - 1
      : NaN,
    printsAfter: exitIdx - entryIdx,
    exitCapacityUsd: exitCapacity,
  };
}

/**
 * Run the whole ladder for one trigger.
 *
 * Nine rungs, each independently filled and exited. The ladder is a *reporting*
 * dimension: decisions are read off the $100 benchmark column, and picking the
 * best-performing rung after the fact would manufacture an edge out of 9× the
 * multiple-testing budget.
 */
export function runLadder(tl, triggerTs, horizonSeconds, exitRule) {
  const rungs = [];
  for (const size of SIZE_LADDER) {
    rungs.push(simulatePosition(tl, triggerTs, horizonSeconds, size, exitRule));
  }
  return rungs;
}

/**
 * Point-in-time snapshot at the trigger, for filters and diagnostics.
 *
 * Reads only the prefix `swaps[0..i]` where `i` is the last print at or before
 * the trigger — so a filter built on this is one you could actually have
 * applied live.
 */
export function triggerContext(tl, triggerTs, { momentumWindowS = 300 } = {}) {
  const swaps = tl.swaps;
  const i = indexAtOrBefore(swaps, triggerTs);
  if (i === -1) return null;

  const o = orientation(tl);
  const state = stateAt(swaps, i, tl);
  const cap = capacityFeatures(state, o);

  // Same-window price return — recorded on every trigger, always, so any result
  // can be residualised on momentum after the fact (SPEC IX.1).
  const back = indexAtOrBefore(swaps, triggerTs - momentumWindowS);
  const pNow = spotFromSqrt(swaps[i].sqrtPriceX96, o);
  const pThen = back >= 0 ? spotFromSqrt(swaps[back].sqrtPriceX96, o) : pNow;
  const priceReturnSameWindow = pThen > 0 ? pNow / pThen - 1 : 0;

  return {
    idx: i,
    state,
    ...cap,
    priceReturnSameWindow,
    launchAgeS: tl.firstSwapAt ? triggerTs - tl.firstSwapAt : NaN,
    printsSoFar: i + 1,
  };
}
