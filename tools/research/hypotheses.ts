#!/usr/bin/env node
// @ts-nocheck
/**
 * The hypothesis register (SPEC Part VII).
 *
 * Each one is a claim that can be wrong. That is the only requirement.
 *
 * Ranked by expected value per unit of effort, which — given that the median
 * forward return is 0.0% and the p25 is −48% — puts **filters and exits above
 * entries**. A rule that avoids the left tail is worth more than a rule that
 * catches the right one.
 *
 * Contract:
 *   id         short handle, used on the CLI
 *   tier       A | B | C — C are controls and are expected to return nothing
 *   title      one line
 *   rationale  why anyone would believe this, stated plainly enough to falsify
 *   falsifier  what would have to be true for this to be wrong
 *   eligible   which launches this rule could ever apply to (point-in-time only)
 *   fit        optional: derive thresholds from TRAIN, frozen before holdout
 *   trigger    first moment the rule fires -> { minute, ts } | null
 *   filter     optional point-in-time gate on pool state at the trigger
 *
 * `trigger` MUST only read bins[0..k] when returning minute k. Reading the
 * whole array and picking the best moment is the mistake this harness exists to
 * prevent; it will produce spectacular, untradeable results.
 *
 * Thresholds here are first guesses unless `fit` says otherwise. Tune on train
 * and read the number off holdout, never the reverse.
 */

import { sumRange, preTradeConcentration, cheapestVenueAt } from "./features.ts";
import { withdrawalFeatures } from "./ticks.ts";
import { quantile } from "./stats.ts";

/**
 * Eligibility.
 *
 * Note what is NOT here: any requirement that the launch survived, traded for
 * a while, or produced at least three bins. The previous version demanded
 * `bins.length >= 3`, which quietly deleted every launch that died inside two
 * minutes — the exact population a filter is supposed to catch — and turned the
 * denominator into a survivor pool.
 */
const traded = (tl) => tl.firstSwapAt > 0 && tl.swaps.length > 0;

/** Standard entry age for the filter hypotheses, in seconds past first swap. */
const ENTRY_AGE_S = Number(process.env.RESEARCH_ENTRY_AGE_S || 300);

const atAge = (tl, seconds) => ({ minute: seconds / 60, ts: tl.firstSwapAt + seconds });

// --- Tier A ----------------------------------------------------------------

/**
 * A1 — Execution-cost filter.
 *
 * The first filter in the engine, and the only one that costs nothing to
 * compute and requires predicting nothing. Fee tiers on this chain run from 1
 * pip to 320,000; the round-trip fee floor alone is the difference between a
 * 0.6% hurdle and a 10% one. Halving the hurdle is a larger and far more
 * reliable effect than any directional signal measured so far.
 */
export const A1 = {
  id: "A1",
  tier: "A",
  title: "Execution-cost filter — trade only where the door is cheap",
  rationale:
    "The round-trip hurdle is known before you predict anything, varies by an order of magnitude across pools, and is paid with certainty. Lowering it is a larger effect than any edge yet measured.",
  falsifier:
    "The low-hurdle cohort shows no better median net return than the full cohort across >= 15 tokens.",
  eligible: traded,
  trigger: (tl) => atAge(tl, ENTRY_AGE_S),
  /**
   * Fit the hurdle threshold on train: the median hurdle across the cohort, so
   * "cheap" means cheaper than typical rather than an invented constant. Frozen
   * and applied unchanged to holdout.
   */
  fit(cohort, ctxOf) {
    const hurdles = [];
    for (const tl of cohort) {
      const ctx = ctxOf(tl);
      if (ctx && Number.isFinite(ctx.hurdleBenchmarkBps)) hurdles.push(ctx.hurdleBenchmarkBps);
    }
    return { maxHurdleBps: hurdles.length ? quantile(hurdles, 0.5) : 500 };
  },
  filter: (ctx, tl, params) =>
    Number.isFinite(ctx.hurdleBenchmarkBps) && ctx.hurdleBenchmarkBps <= (params?.maxHurdleBps ?? 500),
};

/**
 * A3 — Pre-trade allocation concentration.
 *
 * Launches where a few addresses received a large share of supply before the
 * first trade should underperform, because those addresses hold zero-cost
 * inventory and are the marginal seller into any strength.
 *
 * Pre-price, non-momentum, point-in-time, and — unlike every participation
 * feature — not a disguised copy of the price series. Usable as a pure filter
 * even if the directional version fails, which at these hurdles is worth more.
 */
export const A3 = {
  id: "A3",
  tier: "A",
  title: "Pre-trade allocation concentration",
  rationale:
    "Addresses handed supply before a price existed hold zero-cost inventory. They are the marginal seller, and price must absorb them before it can do anything else.",
  falsifier:
    "Top and bottom concentration terciles show no separation in median net return across >= 15 tokens.",
  /**
   * Eligibility requires a *real* allocation to have happened. A launch whose
   * only pre-trade transfers were dust has no concentration to measure, and
   * including it would put every such launch in the "diffuse" bucket for the
   * wrong reason.
   */
  eligible: (tl) => traded(tl) && preTradeConcentration(tl).nRecipients > 0,
  /** Tercile cut fitted on train, frozen, applied unchanged to holdout. */
  fit(cohort) {
    const vals = [];
    for (const tl of cohort) {
      const c = preTradeConcentration(tl);
      if (c.nRecipients > 0) vals.push(c.top5);
    }
    return { lowCut: vals.length ? quantile(vals, 0.33) : 0.1 };
  },
  trigger(tl, params) {
    const c = preTradeConcentration(tl);
    if (!(c.nRecipients > 0)) return null;
    // Fires only on the diffuse-allocation tercile: the claim is that
    // concentrated allocation is a handicap, so the tradeable side is its
    // absence. The concentrated tercile is reported as the mirror.
    if (c.top5 > (params?.lowCut ?? 0.1)) return null;
    return atAge(tl, ENTRY_AGE_S);
  },
};

/**
 * A4 — Capacity as signal.
 *
 * The business exists only in the top volume decile, and capacity is computable
 * before you trade. If `size_max` at first-swap+60s classifies which launches
 * are worth trading at all, then capacity estimation *is* the primary alpha and
 * the directional signal is secondary.
 */
export const A4 = {
  id: "A4",
  tier: "A",
  title: "Capacity as signal — size_max predicts which launches matter",
  rationale:
    "Only the top decile is a business, and pool depth at t+60s is observable before any trade. If depth classifies the decile, capacity estimation is the alpha.",
  falsifier: "size_max at t+60s has no rank correlation with first-hour volume.",
  eligible: traded,
  fit(cohort, ctxOf) {
    const vals = [];
    for (const tl of cohort) {
      const ctx = ctxOf(tl, 60);
      if (ctx && ctx.sizeMax > 0) vals.push(ctx.sizeMax);
    }
    return { minSizeMax: vals.length ? quantile(vals, 0.66) : 100 };
  },
  trigger: (tl) => atAge(tl, 60),
  filter: (ctx, tl, params) => ctx.sizeMax >= (params?.minSizeMax ?? 100),
};

// --- Tier B ----------------------------------------------------------------

/**
 * B1 — Participant acceleration, residualised.
 *
 * The old H1, H2, H5 and H7 collapsed into ONE hypothesis. Buyers, swaps,
 * volume and buy/sell imbalance are a single collinear factor that is mostly
 * price momentum (see the collinearity audit); testing them separately was not
 * diversification, it was the same bet placed four times with an inflated
 * multiple-testing count.
 *
 * This is judged on the residual after regressing out same-window price return.
 * If the residual carries nothing, the family is momentum and closes here.
 */
export const B1 = {
  id: "B1",
  tier: "B",
  title: "Participant acceleration (residualised on price)",
  rationale:
    "Acceleration in distinct buyers, judged only on what it knows that the same-window price return does not already say.",
  falsifier: "The residualised edge is indistinguishable from zero — meaning the family is momentum.",
  eligible: traded,
  residualise: true,
  trigger(tl) {
    const b = tl.bins;
    for (let k = 1; k < Math.min(b.length, 60); k++) {
      const prev = b[k - 1].uniqueBuyers;
      const cur = b[k].uniqueBuyers;
      if (prev >= 3 && cur >= 2 * prev) return { minute: k, ts: b[k].endTs };
    }
    return null;
  },
};

/**
 * B2 — Flow/price divergence.
 *
 * Net flow implies a move against the pool curve; the realised move is smaller.
 * Someone is absorbing. The SIGN of the edge is the experiment, not an
 * assumption — this replaces the old "volume up, price flat", which in a
 * single-sided concentrated pool mechanically measures two-sided churn, i.e.
 * distribution rather than accumulation.
 */
export const B2 = {
  id: "B2",
  tier: "B",
  title: "Flow/price divergence — realised move smaller than flow implies",
  rationale:
    "Net buy flow should move price by a computable amount against the pool curve. When it does not, someone is absorbing it. Which direction that resolves is the experiment.",
  falsifier: "Divergence terciles show no separation in forward net return.",
  eligible: traded,
  trigger(tl) {
    const b = tl.bins;
    for (let k = 2; k < Math.min(b.length, 60); k++) {
      const netFlow = sumRange(b, "buyUsd", k - 1, k + 1) - sumRange(b, "sellUsd", k - 1, k + 1);
      if (!(netFlow > 250)) continue;
      const p0 = b[k - 2].lastPrice;
      const p1 = b[k].lastPrice;
      if (!(p0 > 0) || !(p1 > 0)) continue;
      const realised = p1 / p0 - 1;
      // Sustained net buying that has not moved price is the divergence. The
      // threshold is deliberately loose; the tercile split does the work.
      if (realised < 0.02) return { minute: k, ts: b[k].endTs };
    }
    return null;
  },
};

/**
 * B5 — LP withdrawal as a filter.
 *
 * The only signal in the register that the swap tape cannot contain. A liquidity
 * provider pulling its range emits `ModifyLiquidity` with a negative delta and
 * produces no print at all — price does not move until someone next trades into
 * the thinner book. Everything else here is derived from trades and is therefore
 * downstream of the move; this is upstream of it.
 *
 * It is also the mechanism most consistent with the strongest result the harness
 * has produced: that activity predicts decline. If launches are being
 * distributed rather than accumulated, the LP leaving is what that looks like
 * before the price says so.
 *
 * Requires `node tools/liquidity.ts backfill`; without it the hypothesis is
 * ineligible everywhere rather than silently firing on nothing.
 */
export const B5 = {
  id: "B5",
  tier: "B",
  title: "LP withdrawal — avoid pools whose liquidity is being pulled",
  rationale:
    "An LP pulling its range is invisible in the swap tape and produces no price print. It is the only observable on this chain that is upstream of the move rather than downstream of it.",
  falsifier:
    "Launches with recent liquidity withdrawal show no worse median net return than those without, across >= 15 tokens.",
  /**
   * Eligibility demands **crawl coverage**, not merely the presence of events.
   *
   * This rule fires on the *absence* of withdrawal, so an uncrawled launch —
   * which has no events because nobody looked — would look maximally safe and
   * would be traded every time. Gating on `liquidityCovered` is what keeps B5
   * from measuring the progress of a background job and calling it alpha.
   */
  eligible: (tl) => traded(tl) && tl.liquidityCovered && tl.liquidityEvents.length > 0,
  /** Withdrawal threshold fitted on train, frozen, applied unchanged to holdout. */
  fit(cohort) {
    const vals = [];
    for (const tl of cohort) {
      if (!tl.liquidityCovered || !tl.liquidityEvents?.length) continue;
      const w = withdrawalFeatures(tl.liquidityEvents, {
        untilTs: tl.firstSwapAt + ENTRY_AGE_S,
        untilBlock: blockAt(tl, tl.firstSwapAt + ENTRY_AGE_S),
      });
      vals.push(w.recentRemovedShare);
    }
    // The cohort's own median withdrawal rate, so "quiet" means quieter than
    // typical rather than an invented constant.
    return { maxRecentRemovedShare: vals.length ? quantile(vals, 0.5) : 0.01 };
  },
  trigger(tl, params) {
    const ts = tl.firstSwapAt + ENTRY_AGE_S;
    const w = withdrawalFeatures(tl.liquidityEvents, { untilTs: ts, untilBlock: blockAt(tl, ts) });
    // Fires on the quiet side: the claim is that withdrawal is a handicap, so
    // the tradeable side is its absence.
    if (w.recentRemovedShare > (params?.maxRecentRemovedShare ?? 0.01)) return null;
    return atAge(tl, ENTRY_AGE_S);
  },
};

/**
 * Block number at a timestamp, from the launch's own tape.
 *
 * Liquidity events are ordered by block, and the swap tape is the only clock
 * that maps a timestamp back to one. Falls back to +Infinity only when the tape
 * has nothing at or before `ts`, which cannot happen for an eligible launch.
 */
function blockAt(tl, ts) {
  const swaps = tl.swaps;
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
  return ans >= 0 ? swaps[ans].block : 0;
}

// --- Tier C — controls, expect nothing --------------------------------------

/**
 * C1 — Smart money.
 *
 * Kept as an informative null. The chronological implementation is correct, but
 * the label can only see PnL from indexed launchpad pools, so auction-settled
 * and airdropped wallets book $0. It means "round-tripped profitably in
 * launchpad pools", not "makes money".
 */
export const C1 = {
  id: "C1",
  tier: "C",
  title: "Control: first entry by an already-profitable wallet",
  rationale:
    "Tests whether profitable-wallet participation leads or lags. A null result is the finding: smart money would be confirmation, not cause.",
  falsifier: "Nothing — this is expected to be inconclusive.",
  eligible: traded,
  trigger(tl) {
    const b = tl.bins;
    for (let k = 0; k < Math.min(b.length, 60); k++) {
      if (b[k].smartBuyers >= 1) return { minute: k, ts: b[k].endTs };
    }
    return null;
  },
};

/**
 * C2 — Momentum control.
 *
 * Entry on same-window price return alone, nothing else. This is the control
 * that kills most of the hypothesis list: a signal must beat *this*, not merely
 * beat zero. Every Tier A and B result is reported against it.
 */
export const C2 = {
  id: "C2",
  tier: "C",
  title: "Control: momentum only — buy what has already gone up",
  rationale:
    "The bar every participation-derived signal must clear. If a rule cannot beat naive momentum, it is naive momentum.",
  falsifier: "Nothing — this is a yardstick, not a claim.",
  eligible: traded,
  trigger(tl) {
    const b = tl.bins;
    for (let k = 2; k < Math.min(b.length, 60); k++) {
      const p0 = b[k - 2].lastPrice;
      const p1 = b[k].lastPrice;
      if (p0 > 0 && p1 > 0 && p1 / p0 - 1 > 0.05) return { minute: k, ts: b[k].endTs };
    }
    return null;
  },
};

/**
 * NULL — the control that validates the harness itself.
 *
 * Fires on a launch-id hash, so it carries no information whatsoever. If this
 * ever reports TRADEABLE, the harness is broken and every other result in the
 * run is void. Always runs, every invocation.
 */
export const NULL_CONTROL = {
  id: "NULL",
  tier: "C",
  title: "Control: fires pseudo-randomly, carries no information",
  rationale:
    "Falsification check on the harness itself. This must come back inconclusive. If it does not, nothing else in the output is trustworthy.",
  falsifier: "Nothing — if this passes, the harness is wrong.",
  eligible: traded,
  trigger(tl) {
    let h = 0;
    for (let i = 0; i < tl.launch.length; i++) h = (h * 31 + tl.launch.charCodeAt(i)) >>> 0;
    if (h % 3 !== 0) return null;
    const k = 2 + (h % 5);
    return { minute: k, ts: tl.firstSwapAt + k * 60 };
  },
};

export const ALL = [A1, A3, A4, B1, B2, B5, C1, C2, NULL_CONTROL];
export const BY_ID = Object.fromEntries(ALL.map((h) => [h.id, h]));

/**
 * A2 — Exit-rule research, handled separately.
 *
 * Not a trigger hypothesis: it holds entry fixed and varies the exit, so it is
 * a sweep rather than a rule. Every launch contributes an observation, which
 * gives it the largest effective sample in the project — and since the mass of
 * the return distribution is in the left tail, it is also the hypothesis most
 * likely to pay. Run with `research.ts exits`.
 */
export const A2_EXIT_RULES = [
  { id: "hold", label: "hold to horizon" },
  { id: "dd20", label: "20% drawdown from running high" },
  { id: "dd35", label: "35% drawdown from running high" },
  { id: "dd50", label: "50% drawdown from running high" },
  { id: "flow", label: "first 60s window with sells > buys" },
  { id: "lppull", label: "first LP withdrawal after entry" },
  { id: "prot20", label: "20% drawdown OR LP withdrawal, whichever first" },
  { id: "prot35", label: "35% drawdown OR LP withdrawal, whichever first" },
];
