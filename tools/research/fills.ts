#!/usr/bin/env node
// @ts-nocheck
/**
 * The fill simulator (SPEC Part V).
 *
 * Answers one question: if I had pushed $N through this pool at this instant,
 * what price would I actually have got?
 *
 * This is the component the whole project rests on. Every "net return" number
 * downstream is this file's output minus this file's costs, so an error here is
 * invisible and fatal — which is why V.3 makes it the only blocking gate in the
 * build plan: the simulator must reproduce trades that really happened before
 * it is allowed to price trades that did not.
 *
 * ## Math
 *
 * Standard Uniswap v3/v4 concentrated liquidity within the active tick range.
 * With `x` = currency0, `y` = currency1, `L` = active liquidity and
 * `√P = sqrt(y_raw/x_raw) · 2^96`:
 *
 *   zeroForOne (pay x, receive y), price falls:
 *     √P' = (L·2^96·√P) / (L·2^96 + Δx·√P)
 *     Δy  = L·(√P − √P') / 2^96
 *
 *   oneForZero (pay y, receive x), price rises:
 *     √P' = √P + (Δy·2^96) / L
 *     Δx  = L·2^96·(√P' − √P) / (√P'·√P)
 *
 * Fees come off the input first, at the rate the pool actually charged
 * (`Swap.fee`, in pips) — never the static `Pool.fee`, which on this chain is
 * the initialize value and is not what gets paid.
 *
 * ## Deliberate limitation
 *
 * Cross-tick behaviour is unknown without a tick-level liquidity map
 * (`ModifyLiquidity` is decoded by the indexer and discarded). So a trade that
 * would leave the active range returns `EXCEEDS_RANGE` and the rung is treated
 * as **unfillable**. That is a finding — "this signal has $50 of capacity" —
 * not a gap to be papered over by extrapolating liquidity we cannot see.
 */

import { segments } from "./ticks.ts";

const Q96 = 2n ** 96n;

/** How far price may move inside one fill before we call it out-of-range. */
const MAX_IN_RANGE_MOVE_BPS = Number(process.env.RESEARCH_MAX_RANGE_BPS || 2000);

// --- core sqrt-price math (exact integer, no float drift) -------------------

/** √P after paying `amountIn` of currency0. Price falls. */
export function nextSqrtPriceZeroForOne(sqrtP, liquidity, amountIn) {
  if (amountIn === 0n) return sqrtP;
  const numerator1 = liquidity * Q96;
  const denominator = numerator1 + amountIn * sqrtP;
  if (denominator <= 0n) return 0n;
  return (numerator1 * sqrtP) / denominator;
}

/** √P after paying `amountIn` of currency1. Price rises. */
export function nextSqrtPriceOneForZero(sqrtP, liquidity, amountIn) {
  if (amountIn === 0n) return sqrtP;
  if (liquidity === 0n) return 0n;
  return sqrtP + (amountIn * Q96) / liquidity;
}

/** Currency0 released when √P moves between two bounds. */
export function amount0Delta(sqrtA, sqrtB, liquidity) {
  const [lo, hi] = sqrtA < sqrtB ? [sqrtA, sqrtB] : [sqrtB, sqrtA];
  if (lo === 0n) return 0n;
  return (liquidity * Q96 * (hi - lo)) / (hi * lo);
}

/** Currency1 released when √P moves between two bounds. */
export function amount1Delta(sqrtA, sqrtB, liquidity) {
  const [lo, hi] = sqrtA < sqrtB ? [sqrtA, sqrtB] : [sqrtB, sqrtA];
  return (liquidity * (hi - lo)) / Q96;
}

// --- orientation -----------------------------------------------------------

/**
 * Pool orientation, derived once per launch.
 *
 * `tokenIsCurrency` is 0 when the launched token is currency0 and 1 when it is
 * currency1. Everything about direction and decimal scaling follows from it,
 * and getting it backwards silently inverts every price, so it is computed in
 * exactly one place.
 */
export function orientation(tl) {
  const tokenIsC1 = tl.tokenIsCurrency !== 0;
  return {
    tokenIsC1,
    tokenDecimals: tl.decimals || 18,
    quoteDecimals: 18, // native quote on this chain; wrapped quotes are also 18
  };
}

/**
 * Spot price of one whole token, denominated in whole quote units.
 *
 * Derived from √P rather than read from `Swap.priceUSD` because the fill
 * simulator must be able to price a *hypothetical* pool state, one that no swap
 * ever printed.
 */
export function spotFromSqrt(sqrtP, o) {
  if (sqrtP <= 0n) return 0;
  // P = y_raw / x_raw, computed in float only after the ratio is taken so the
  // 2^96 scaling never costs precision.
  const s = Number(sqrtP) / Number(Q96);
  const p = s * s;
  if (!Number.isFinite(p) || p <= 0) return 0;
  const scale = 10 ** (o.tokenDecimals - o.quoteDecimals);
  // token is currency1 → price of y in x = (1/P) · 10^(dy−dx)
  // token is currency0 → price of x in y = P · 10^(dx−dy)
  return o.tokenIsC1 ? (1 / p) * scale : p * scale;
}

// --- the simulator ---------------------------------------------------------

/**
 * Simulate one fill against a frozen pool state.
 *
 * `state` is `{ sqrtPriceX96, liquidity, feePips }` — every field of it is
 * carried on every `Swap` row, so a fill can be priced at any instant the tape
 * covers without inventing anything.
 *
 * `direction` is 'buy' (quote in, token out) or 'sell' (token in, quote out).
 * `sizeQuote` is in whole quote units for a buy, and `sizeTokens` in whole
 * tokens for a sell — a sell is sized in what you are actually holding, not in
 * the dollars you hope to receive.
 */
export function simulateFill(state, o, direction, { sizeQuote = 0, sizeTokens = 0 } = {}) {
  const sqrtP = state.sqrtPriceX96;
  const L = state.liquidity;
  const feePips = state.feePips;

  const spot = spotFromSqrt(sqrtP, o);
  const fail = (reason) => ({ filled: false, fillReason: reason, spot });

  if (sqrtP <= 0n) return fail("NO_PRICE");
  if (L <= 0n) return fail("NO_LIQUIDITY");
  if (feePips < 0 || feePips >= 1_000_000) return fail("BAD_FEE");

  const buying = direction === "buy";
  // Which currency am I paying in? Buying the token means paying the quote.
  const payingCurrency0 = buying ? o.tokenIsC1 : !o.tokenIsC1;

  const payDecimals = buying ? o.quoteDecimals : o.tokenDecimals;
  const paySize = buying ? sizeQuote : sizeTokens;
  if (!(paySize > 0)) return fail("ZERO_SIZE");

  const amountInGross = toRaw(paySize, payDecimals);
  if (amountInGross <= 0n) return fail("ZERO_SIZE");

  const feeRaw = (amountInGross * BigInt(feePips)) / 1_000_000n;
  const amountIn = amountInGross - feeRaw;
  if (amountIn <= 0n) return fail("FEE_EXCEEDS_SIZE");

  /**
   * With a tick map, walk across ranges. Without one, stay inside the active
   * range and refuse anything that would leave it — see the note at the top of
   * the file about why extrapolating unobserved liquidity is worse than
   * reporting a capacity limit.
   */
  let nextSqrt;
  let amountOutRaw;
  let crossedTicks = 0;

  if (state.tickMap && state.tickMap.ticks.length > 0) {
    const walked = walkTicks(state.tickMap, sqrtP, L, payingCurrency0, amountIn);
    if (!walked.ok) return fail(walked.reason);
    nextSqrt = walked.endSqrt;
    amountOutRaw = walked.amountOut;
    crossedTicks = walked.crossed;
  } else {
    nextSqrt = payingCurrency0
      ? nextSqrtPriceZeroForOne(sqrtP, L, amountIn)
      : nextSqrtPriceOneForZero(sqrtP, L, amountIn);
    if (nextSqrt <= 0n) return fail("NO_LIQUIDITY");

    amountOutRaw = payingCurrency0
      ? amount1Delta(sqrtP, nextSqrt, L)
      : amount0Delta(sqrtP, nextSqrt, L);
  }
  if (amountOutRaw <= 0n) return fail("NO_LIQUIDITY");

  const outDecimals = buying ? o.tokenDecimals : o.quoteDecimals;
  const amountOut = fromRaw(amountOutRaw, outDecimals);

  /**
   * Out-of-range guard.
   *
   * Without a tick liquidity map we cannot know where the active range ends, so
   * we refuse any fill that moves price further than a threshold — beyond that
   * the constant-liquidity assumption is doing all the work and the answer is
   * fiction dressed as arithmetic. Returning UNFILLABLE here is what makes
   * capacity limits show up as capacity limits.
   */
  const moveBps = Math.abs(Number(nextSqrt - sqrtP) / Number(sqrtP)) * 2 * 10_000;
  // The guard applies only when we are guessing. With a tick map the price move
  // is derived from observed liquidity, so a large move is a real answer.
  const guarded = !(state.tickMap && state.tickMap.ticks.length > 0);
  if (!Number.isFinite(moveBps) || (guarded && moveBps > MAX_IN_RANGE_MOVE_BPS)) {
    return { ...fail("EXCEEDS_RANGE"), moveBps };
  }

  // Execution price, size-weighted — the whole reason spot is not enough.
  const avgPrice = buying ? paySize / amountOut : amountOut / paySize;
  const impactBps = spot > 0 ? (buying ? avgPrice / spot - 1 : 1 - avgPrice / spot) * 10_000 : 0;

  return {
    filled: true,
    fillReason: "OK",
    spot,
    avgPrice,
    impactBps,
    feePips,
    feeQuote: buying ? fromRaw(feeRaw, o.quoteDecimals) : fromRaw(feeRaw, o.tokenDecimals) * spot,
    amountOut,
    endSqrtPriceX96: nextSqrt,
    moveBps,
    crossedTicks,
  };
}

/**
 * Consume `amountIn` across as many tick ranges as it takes.
 *
 * The standard Uniswap swap loop. Each segment carries its own active
 * liquidity; we spend as much as the segment can absorb, cross into the next,
 * and stop when the input runs out. Arithmetic inside a segment is the same
 * exact BigInt math the in-range path uses, which is what keeps the validated
 * 0 bps reproduction intact — the tick map only decides where segments end.
 */
function walkTicks(tickMap, sqrtP, liquidity, payingCurrency0, amountIn) {
  let remaining = amountIn;
  let amountOut = 0n;
  let sqrtCur = sqrtP;
  let crossed = 0;

  for (const seg of segments(tickMap, sqrtP, liquidity, payingCurrency0)) {
    if (remaining <= 0n) break;
    if (seg.liquidity <= 0n) {
      // A range with no liquidity cannot absorb anything; step over it.
      sqrtCur = seg.sqrtEnd;
      crossed += 1;
      continue;
    }

    // What it costs to traverse this whole segment.
    const capacity = payingCurrency0
      ? amount0Delta(seg.sqrtStart, seg.sqrtEnd, seg.liquidity)
      : amount1Delta(seg.sqrtStart, seg.sqrtEnd, seg.liquidity);

    if (!seg.final && capacity > 0n && remaining >= capacity) {
      // Cross it entirely.
      amountOut += payingCurrency0
        ? amount1Delta(seg.sqrtStart, seg.sqrtEnd, seg.liquidity)
        : amount0Delta(seg.sqrtStart, seg.sqrtEnd, seg.liquidity);
      remaining -= capacity;
      sqrtCur = seg.sqrtEnd;
      crossed += 1;
      continue;
    }

    // Stops inside this segment.
    const end = payingCurrency0
      ? nextSqrtPriceZeroForOne(seg.sqrtStart, seg.liquidity, remaining)
      : nextSqrtPriceOneForZero(seg.sqrtStart, seg.liquidity, remaining);
    if (end <= 0n) return { ok: false, reason: "NO_LIQUIDITY" };

    amountOut += payingCurrency0
      ? amount1Delta(seg.sqrtStart, end, seg.liquidity)
      : amount0Delta(seg.sqrtStart, end, seg.liquidity);
    sqrtCur = end;
    remaining = 0n;
    break;
  }

  // Ran out of pool before running out of money: the trade genuinely does not
  // fit, which is a capacity finding rather than an approximation failure.
  if (remaining > 0n) return { ok: false, reason: "EXCEEDS_POOL" };
  return { ok: true, endSqrt: sqrtCur, amountOut, crossed };
}

/** Whole units → raw integer units, without going through a lossy float exponent. */
export function toRaw(amount, decimals) {
  if (!(amount > 0)) return 0n;
  const s = amount.toExponential(17);
  const [mantissa, expPart] = s.split("e");
  const exp = Number(expPart);
  const digits = mantissa.replace("-", "").replace(".", "");
  // mantissa has one digit before the point, so value = 0.<digits> × 10^(exp+1)
  const shift = exp + 1 - digits.length + decimals;
  if (shift >= 0) return BigInt(digits) * 10n ** BigInt(shift);
  const div = 10n ** BigInt(-shift);
  return BigInt(digits) / div;
}

/** Raw integer units → whole units. */
export function fromRaw(raw, decimals) {
  if (raw === 0n) return 0;
  const d = 10n ** BigInt(decimals);
  const whole = raw / d;
  const frac = raw % d;
  return Number(whole) + Number(frac) / Number(d);
}

// --- validation gate (SPEC V.3) --------------------------------------------

/**
 * Replay real swaps through the simulator.
 *
 * For each consecutive pair in a pool, start from the earlier swap's reported
 * √P and liquidity, push the later swap's own input through, and compare the
 * resulting √P to what the chain actually printed.
 *
 * Two populations are reported because they answer different questions:
 *
 *   - **stable-liquidity**: pairs where liquidity did not change between the
 *     two prints. This isolates the simulator's arithmetic, and is the number
 *     the 5 bps gate is judged on.
 *   - **all**: every pair, including those where an LP moved between prints.
 *     Its error is the cost of not indexing `ModifyLiquidity`, and it is worth
 *     seeing rather than hiding.
 */
export function validateSimulator(timelines, { limit = 250_000 } = {}) {
  const errsStable = [];
  const errsAll = [];
  /**
   * How far price actually moved on each replayed swap.
   *
   * Without this the gate is worthless: if every trade moves price by 0 bps
   * then predicting "no move" scores a perfect 0 bps error while modelling
   * nothing. The error is only meaningful next to the move it was predicting.
   */
  const movesStable = [];
  let pairs = 0;
  let skippedRange = 0;
  let skippedZero = 0;

  for (const tl of timelines.values()) {
    const o = orientation(tl);
    const swaps = tl.swaps;
    for (let i = 1; i < swaps.length; i++) {
      if (errsAll.length >= limit) break;
      const prev = swaps[i - 1];
      const cur = swaps[i];

      if (prev.sqrtPriceX96 <= 0n || cur.sqrtPriceX96 <= 0n) continue;
      if (prev.liquidity <= 0n) continue;
      if (!(cur.tokens > 0) || !(cur.quote > 0)) {
        skippedZero += 1;
        continue;
      }

      const state = {
        sqrtPriceX96: prev.sqrtPriceX96,
        liquidity: prev.liquidity,
        feePips: cur.feePips,
      };
      const res = cur.isBuy
        ? simulateFill(state, o, "buy", { sizeQuote: cur.quote })
        : simulateFill(state, o, "sell", { sizeTokens: cur.tokens });

      if (!res.filled) {
        if (res.fillReason === "EXCEEDS_RANGE") skippedRange += 1;
        continue;
      }

      pairs += 1;
      // Relative error in √P doubled, because price is √P squared: an x bps
      // error in √P is a 2x bps error in the price the trade actually got.
      const predicted = Number(res.endSqrtPriceX96);
      const observed = Number(cur.sqrtPriceX96);
      const errBps = Math.abs(predicted / observed - 1) * 2 * 10_000;
      if (!Number.isFinite(errBps)) continue;

      const moveBps = Math.abs(observed / Number(prev.sqrtPriceX96) - 1) * 2 * 10_000;

      errsAll.push(errBps);
      if (prev.liquidity === cur.liquidity) {
        errsStable.push(errBps);
        movesStable.push(moveBps);
      }
    }
  }

  const pct = (xs, q) => {
    if (!xs.length) return NaN;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  };

  return {
    pairs,
    skippedRange,
    skippedZero,
    /**
     * The size of the thing being predicted. A median error of 0 bps is only
     * impressive if the median move is not also 0 bps.
     */
    move: {
      medianBps: pct(movesStable, 0.5),
      p75Bps: pct(movesStable, 0.75),
      p95Bps: pct(movesStable, 0.95),
      p99Bps: pct(movesStable, 0.99),
    },
    stable: {
      n: errsStable.length,
      medianBps: pct(errsStable, 0.5),
      p75Bps: pct(errsStable, 0.75),
      p95Bps: pct(errsStable, 0.95),
      p99Bps: pct(errsStable, 0.99),
      maxBps: errsStable.reduce((a, b) => (b > a ? b : a), 0),
      within5: errsStable.filter((e) => e < 5).length / (errsStable.length || 1),
    },
    all: {
      n: errsAll.length,
      medianBps: pct(errsAll, 0.5),
      p75Bps: pct(errsAll, 0.75),
      p95Bps: pct(errsAll, 0.95),
      within5: errsAll.filter((e) => e < 5).length / (errsAll.length || 1),
    },
  };
}

export { Q96, MAX_IN_RANGE_MOVE_BPS };
