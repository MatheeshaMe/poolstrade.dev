#!/usr/bin/env node
/**
 * The backtest engine.
 *
 * Takes launch timelines and a hypothesis, and answers one question:
 *
 *   "If I had followed this exact rule over every launch on this chain, with
 *    realistic fills and costs and no knowledge of the future, what would have
 *    happened — and is it distinguishable from doing it at random?"
 *
 * Three things make an on-chain backtest lie, and each is handled explicitly:
 *
 *   1. Look-ahead. Signals read bin prefixes only; smart-money labels are
 *      rebuilt chronologically (see features.mjs). Fills happen on a swap that
 *      is strictly after the trigger — you cannot trade the print that told you.
 *   2. Survivorship. The cohort includes launches that died. They are the
 *      denominator; dropping them invents a strategy.
 *   3. Overfitting. Every result is reported on a time-split holdout the
 *      thresholds were not tuned on, and a train-only edge is called out.
 */

import { buildBins, buildBidBins } from "./features.mjs";

/** Execution assumptions. Deliberately pessimistic — being wrong here is expensive. */
export const DEFAULT_COSTS = {
  /** Price impact + spread paid on entry and again on exit, in basis points. */
  slippageBps: Number(process.env.RESEARCH_SLIPPAGE_BPS || 150),
  /** Pool fee per side, bps. Overridden per-launch by the pool's own fee when known. */
  feeBps: Number(process.env.RESEARCH_FEE_BPS || 100),
  /** Flat gas cost per round trip, USD. */
  gasUsd: Number(process.env.RESEARCH_GAS_USD || 0.5),
  /** Fixed notional per trade, USD. Constant sizing keeps EV interpretable. */
  positionUsd: Number(process.env.RESEARCH_POSITION_USD || 100),
};

/** Forward horizons to measure, in seconds. */
export const HORIZONS = [
  { label: "1h", seconds: 3600 },
  { label: "6h", seconds: 21600 },
  { label: "24h", seconds: 86400 },
];

const MIN_SAMPLES = Number(process.env.RESEARCH_MIN_SAMPLES || 30);

// --- execution -------------------------------------------------------------

/**
 * Simulate one trade.
 *
 * Entry is the first swap strictly after `triggerTs`. If no such swap exists,
 * there is no fill and the trade never happened — it is not a loss, it is a
 * missed signal, and it is counted separately so a rule that mostly cannot be
 * filled is visible as such rather than silently flattering the average.
 */
export function simulateTrade(tl, triggerTs, horizonSeconds, costs) {
  const swaps = tl.swaps;

  let entryIdx = -1;
  for (let i = 0; i < swaps.length; i++) {
    if (swaps[i].ts > triggerTs) {
      entryIdx = i;
      break;
    }
  }
  if (entryIdx === -1) return { filled: false };

  const entry = swaps[entryIdx];
  if (!(entry.price > 0)) return { filled: false };

  const feeBps = tl.poolFee > 0 ? tl.poolFee / 100 : costs.feeBps;
  const costRate = (costs.slippageBps + feeBps) / 10_000;

  const entryPrice = entry.price * (1 + costRate);
  const deadline = entry.ts + horizonSeconds;

  // Exit at the last observed price inside the horizon.
  let exitRaw = entry.price;
  let exitTs = entry.ts;
  let swapsAfter = 0;
  for (let i = entryIdx + 1; i < swaps.length; i++) {
    if (swaps[i].ts > deadline) break;
    if (swaps[i].price > 0) {
      exitRaw = swaps[i].price;
      exitTs = swaps[i].ts;
    }
    swapsAfter += 1;
  }

  const exitPrice = exitRaw * (1 - costRate);
  const grossReturn = (exitPrice - entryPrice) / entryPrice;
  const netUsd = costs.positionUsd * grossReturn - costs.gasUsd;

  /**
   * A token that printed almost nothing after entry could not actually have
   * been exited at screen price — the same fiction `wallet_token_pnl` caps with
   * 24h volume. Rather than pick one convention, both are carried and the
   * verdict is only trusted when they agree.
   */
  const illiquid = swapsAfter < 3;

  return {
    filled: true,
    entryTs: entry.ts,
    exitTs,
    entryPrice,
    exitPrice,
    swapsAfter,
    illiquid,
    returnOptimistic: grossReturn - costs.gasUsd / costs.positionUsd,
    returnPessimistic: illiquid ? -1 : grossReturn - costs.gasUsd / costs.positionUsd,
    netUsd,
  };
}

// --- statistics ------------------------------------------------------------

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function median(xs) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Bootstrap CI on the mean.
 *
 * Launch returns are violently non-normal — most are small negatives and a
 * couple are +900% — so a t-interval would be nonsense. Resampling makes no
 * distributional claim.
 */
function bootstrapCI(xs, { iterations = 2000, alpha = 0.05, seed = 42 } = {}) {
  if (xs.length < 2) return [NaN, NaN];
  let state = seed >>> 0;
  const rand = () => {
    // xorshift32 — deterministic, so two runs of the same data agree.
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 1_000_000) / 1_000_000;
  };

  const means = [];
  for (let i = 0; i < iterations; i++) {
    let acc = 0;
    for (let j = 0; j < xs.length; j++) acc += xs[Math.floor(rand() * xs.length)];
    means.push(acc / xs.length);
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor((alpha / 2) * means.length)];
  const hi = means[Math.floor((1 - alpha / 2) * means.length)];
  return [lo, hi];
}

function summarize(returns) {
  const [lo, hi] = bootstrapCI(returns);
  return {
    n: returns.length,
    mean: mean(returns),
    median: median(returns),
    hitRate: returns.length ? returns.filter((r) => r > 0).length / returns.length : 0,
    ciLow: lo,
    ciHigh: hi,
  };
}

/**
 * Verdict.
 *
 * "Insufficient evidence" is a first-class outcome and by far the most common
 * honest one. A rule is only called +EV when the interval clears zero on the
 * pessimistic convention too, and when it beats unconditional entry — a rule
 * that makes money only because launchpad tokens happened to go up in the
 * sample is not a rule, it is beta.
 */
function verdict(signal, signalPessimistic, base) {
  if (signal.n < MIN_SAMPLES) return "INSUFFICIENT EVIDENCE";
  if (signal.ciLow > 0 && signalPessimistic.ciLow > 0 && signal.mean > base.mean) return "+EV";
  if (signal.ciHigh < 0) return "-EV";
  return "INCONCLUSIVE";
}

// --- the run ---------------------------------------------------------------

/**
 * Evaluate one hypothesis over one cohort.
 *
 * The base rate is not "the market". It is the same cohort entered
 * unconditionally at the signal's own median trigger minute, so signal and
 * control differ in *when they were told to buy* and nothing else. Comparing
 * against entry-at-minute-zero instead would let launch-minute drift do the
 * work.
 */
function evaluate(cohort, hypothesis, horizon, costs) {
  const triggers = [];
  for (const tl of cohort) {
    if (!hypothesis.eligible(tl)) continue;
    const fire = hypothesis.trigger(tl);
    if (fire === null || fire === undefined) continue;
    triggers.push({ tl, triggerTs: fire.ts, minute: fire.minute });
  }

  const sigOpt = [];
  const sigPess = [];
  let unfilled = 0;
  const examples = [];

  for (const t of triggers) {
    const trade = simulateTrade(t.tl, t.triggerTs, horizon.seconds, costs);
    if (!trade.filled) {
      unfilled += 1;
      continue;
    }
    sigOpt.push(trade.returnOptimistic);
    sigPess.push(trade.returnPessimistic);
    if (examples.length < 5)
      examples.push({ launch: t.tl.launch, symbol: t.tl.symbol, minute: t.minute, ret: trade.returnOptimistic });
  }

  const medianMinute = triggers.length
    ? median(triggers.map((t) => t.minute))
    : 5;

  // Control: every eligible launch, entered at the same age, no condition.
  const baseOpt = [];
  for (const tl of cohort) {
    if (!hypothesis.eligible(tl)) continue;
    if (!tl.firstSwapAt) continue;
    const ts = tl.firstSwapAt + medianMinute * 60;
    const trade = simulateTrade(tl, ts, horizon.seconds, costs);
    if (trade.filled) baseOpt.push(trade.returnOptimistic);
  }

  const signal = summarize(sigOpt);
  const signalPess = summarize(sigPess);
  const base = summarize(baseOpt);

  return {
    horizon: horizon.label,
    triggered: triggers.length,
    unfilled,
    medianTriggerMinute: medianMinute,
    signal,
    signalPessimistic: signalPess,
    base,
    lift: signal.mean - base.mean,
    verdict: verdict(signal, signalPess, base),
    examples,
  };
}

/**
 * Split the cohort in time.
 *
 * Random splits leak: two launches minutes apart share a market regime, so a
 * random holdout is not out-of-sample in any way that matters. Splitting by
 * launch time means the holdout is genuinely later.
 */
export function timeSplit(timelines, fraction = 0.7) {
  const all = [...timelines.values()].filter((t) => t.createdAt > 0);
  all.sort((a, b) => a.createdAt - b.createdAt);
  const cut = Math.floor(all.length * fraction);
  return { train: all.slice(0, cut), holdout: all.slice(cut) };
}

/** Attach bins once, so every hypothesis reads the same precomputed timeline. */
export function prepare(timelines) {
  for (const tl of timelines.values()) {
    tl.bins = buildBins(tl);
    tl.bidBins = buildBidBins(tl);
  }
  return timelines;
}

export function runHypothesis(hypothesis, split, { costs = DEFAULT_COSTS } = {}) {
  const out = { id: hypothesis.id, title: hypothesis.title, rationale: hypothesis.rationale, results: [] };
  for (const horizon of HORIZONS) {
    out.results.push({
      horizon: horizon.label,
      train: evaluate(split.train, hypothesis, horizon, costs),
      holdout: evaluate(split.holdout, hypothesis, horizon, costs),
    });
  }
  return out;
}

export { summarize, bootstrapCI, median, mean, MIN_SAMPLES };
