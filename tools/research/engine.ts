#!/usr/bin/env node
// @ts-nocheck
/**
 * The backtest engine.
 *
 * Takes launch timelines and a hypothesis, and answers one question:
 *
 *   "If I had followed this exact rule over every launch on this chain, with
 *    realistic fills and costs and no knowledge of the future, what would have
 *    happened — and is it distinguishable from doing it at random?"
 *
 * Five things make an on-chain backtest lie, and each is handled explicitly:
 *
 *   1. **Look-ahead.** Signals read bin prefixes only; smart-money labels are
 *      rebuilt chronologically; pool state is read at or before the trigger.
 *      Fills happen strictly after the trigger — you cannot trade the print
 *      that told you to trade.
 *   2. **Survivorship.** The cohort includes launches that died within minutes.
 *      They are the denominator; dropping them invents a strategy.
 *   3. **Overfitting.** Thresholds are fitted on train, frozen, and applied
 *      unchanged to holdout. A train-only edge is called out as such.
 *   4. **Fake sample size.** Intervals resample tokens, not trades. The top
 *      launch is a quarter of all trading; treating its 100,000 swaps as
 *      100,000 independent observations is the easiest way to be confidently
 *      wrong.
 *   5. **Right-censoring.** The tape ends at the sync frontier. A horizon that
 *      runs past it has an unknown outcome, and the newest launches — which are
 *      exactly the holdout — are the most affected. Censored positions are
 *      excluded and counted, never exited at the last print and called a
 *      24-hour return.
 */

import { buildBins, buildBidBins, annotateSmartMoney } from "./features.ts";
import {
  simulatePosition,
  triggerContext,
  runLadder,
  SIZE_LADDER,
  BENCHMARK_SIZE_USD,
  HORIZONS,
  EXIT_RULES,
  GAS_ROUND_TRIP_USD,
} from "./outcomes.ts";
import { summarize, verdict, residualise, medianPValue, median, MIN_SAMPLES, MIN_DISTINCT_TOKENS } from "./stats.ts";
import { C2 } from "./hypotheses.ts";

export const TRAIN_FRACTION = Number(process.env.RESEARCH_TRAIN_FRACTION || 0.7);

/**
 * The latest a rule is allowed to fire, in seconds past first swap.
 *
 * Used as slack when deciding which launches are observable for a horizon, so
 * every hypothesis is judged on the same population and cross-hypothesis
 * comparison means something.
 */
export const MAX_TRIGGER_AGE_S = Number(process.env.RESEARCH_MAX_TRIGGER_AGE_S || 3600);

/** Named exit rules, resolved from the string ids the CLI accepts. */
export const EXIT_BY_ID = {
  hold: EXIT_RULES.horizon,
  dd20: EXIT_RULES.drawdown(0.2),
  dd35: EXIT_RULES.drawdown(0.35),
  dd50: EXIT_RULES.drawdown(0.5),
  flow: EXIT_RULES.flowFlip,
  lppull: EXIT_RULES.liquidityPull,
  prot20: EXIT_RULES.protective(0.2),
  prot35: EXIT_RULES.protective(0.35),
};

// --- preparation -----------------------------------------------------------

/** Attach bins once, so every hypothesis reads the same precomputed timeline. */
export function prepare(timelines) {
  annotateSmartMoney(timelines);
  for (const tl of timelines.values()) {
    tl.bins = buildBins(tl);
    tl.bidBins = buildBidBins(tl);
  }
  return timelines;
}

/**
 * Split the cohort in time, within the horizon-observable population.
 *
 * Random splits leak: two launches minutes apart share a market regime, so a
 * random holdout is not out-of-sample in any way that matters. Splitting by
 * launch creation time means the holdout is genuinely later.
 *
 * `minForwardS` is what makes this correct on a still-syncing chain. The tape
 * ends at the sync frontier, and the newest launches have almost no forward
 * data — the last decile has a median of 0.3 hours. A plain 70/30 split by
 * launch time puts *all* of those in the holdout, so at a 24-hour horizon the
 * holdout is not a hard test, it is an empty one, and every rule comes back
 * "nothing survived" regardless of merit.
 *
 * The fix is to split within the population that can actually be observed for
 * the horizon in question. This is *administrative* censoring — the frontier is
 * wherever the indexer happened to reach, which is independent of how any token
 * performed — so dropping unobservable launches is unbiased, unlike dropping
 * launches for having died, which is not.
 *
 * The cost is an honest one: at long horizons the cohort shrinks, and the
 * caller is told by how much.
 */
export function timeSplit(timelines, fraction = TRAIN_FRACTION, { minForwardS = 0 } = {}) {
  const all = [...timelines.values()].filter((t) => t.createdAt > 0);
  const observable = all.filter(
    (t) => !minForwardS || (t.firstSwapAt > 0 && t.firstSwapAt + minForwardS <= t.tapeEndTs),
  );
  observable.sort((a, b) => a.createdAt - b.createdAt);
  const cut = Math.floor(observable.length * fraction);
  return {
    train: observable.slice(0, cut),
    holdout: observable.slice(cut),
    /** Launches excluded because the horizon runs past the end of the tape. */
    censoredOut: all.filter((t) => t.firstSwapAt > 0).length - observable.filter((t) => t.firstSwapAt > 0).length,
    observable: observable.length,
    total: all.length,
  };
}

// --- trigger collection ----------------------------------------------------

/** Memoised point-in-time context, keyed by (launch, ts). Capacity is not cheap. */
function makeContextCache() {
  const cache = new Map();
  return (tl, ts) => {
    const key = `${tl.launch}|${ts}`;
    if (cache.has(key)) return cache.get(key);
    const ctx = triggerContext(tl, ts);
    cache.set(key, ctx);
    return ctx;
  };
}

/**
 * Fire a hypothesis over a cohort and collect its triggers.
 *
 * The filter, if any, is applied to the point-in-time context at the trigger —
 * so an execution-cost or capacity gate is evaluated on state that existed when
 * the decision would have been made, and remains a legitimate live filter.
 */
function collectTriggers(cohort, hypothesis, params, ctxOf) {
  const triggers = [];
  for (const tl of cohort) {
    if (!hypothesis.eligible(tl)) continue;
    const fire = hypothesis.trigger(tl, params);
    if (fire === null || fire === undefined) continue;
    const ctx = ctxOf(tl, fire.ts);
    if (!ctx) continue;
    if (hypothesis.filter && !hypothesis.filter(ctx, tl, params)) continue;
    triggers.push({ tl, ts: fire.ts, minute: fire.minute, ctx });
  }
  return triggers;
}

/**
 * Evaluate a set of triggers at every rung of the ladder.
 *
 * Returns one summary per size. The ladder is a *reporting* dimension: the
 * verdict is read off the $100 benchmark column only. Nine sizes x five
 * horizons x eight hypotheses is 360 cells, and picking the best one
 * manufactures alpha out of nothing.
 */
function evaluateLadder(triggers, horizonSeconds, exitRule, { residualiseOnPrice = false } = {}) {
  const bySize = [];

  for (const size of SIZE_LADDER) {
    let observations = [];
    let censored = 0;
    let unfilled = 0;
    let exitBlocked = 0;
    const fillReasons = new Map();

    for (const t of triggers) {
      const pos = simulatePosition(t.tl, t.ts, horizonSeconds, size, exitRule);
      if (!pos.filled) {
        if (pos.censored) censored += 1;
        else if (pos.exitBlocked) exitBlocked += 1;
        else unfilled += 1;
        fillReasons.set(pos.fillReason, (fillReasons.get(pos.fillReason) || 0) + 1);
        continue;
      }
      observations.push({
        token: t.tl.launch,
        value: pos.netReturn,
        priceReturnSameWindow: t.ctx.priceReturnSameWindow,
        grossReturn: pos.grossReturn,
        exitReason: pos.exitReason,
        exitCapacityUsd: pos.exitCapacityUsd,
        entryCapacityUsd: t.ctx.sizeMax,
      });
    }

    const raw = observations;
    if (residualiseOnPrice) observations = residualise(observations);

    /**
     * Attempted = filled + unfillable, but NOT censored. A censored position is
     * one we declined to score, not one that failed to fill; folding it into the
     * denominator would make a fill-rate gate fire on sync progress.
     */
    const attempted = observations.length + unfilled + exitBlocked;
    const fillRate = attempted > 0 ? observations.length / attempted : 0;

    bySize.push({
      size,
      summary: summarize(observations),
      rawSummary: residualiseOnPrice ? summarize(raw) : null,
      fillRate,
      censored,
      unfilled,
      exitBlocked,
      fillReasons: [...fillReasons.entries()].sort((a, b) => b[1] - a[1]),
      /** SPEC II.4: how often the exit was thinner than the entry. */
      exitTighterPct:
        raw.length > 0
          ? raw.filter((o) => o.exitCapacityUsd < o.entryCapacityUsd).length / raw.length
          : NaN,
      exitReasons: tally(raw.map((o) => o.exitReason)),
    });
  }

  return bySize;
}

function tally(xs) {
  const m = new Map();
  for (const x of xs) m.set(x, (m.get(x) || 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

/**
 * The timing control: same cohort, entered unconditionally at the signal's own
 * median trigger age.
 *
 * Signal and control then differ in *when they were told to buy* and nothing
 * else. Comparing against entry-at-minute-zero instead would let launch-minute
 * drift do the work and flatter any rule that happens to fire late.
 */
function timingControl(cohort, hypothesis, triggers, horizonSeconds, exitRule, ctxOf) {
  const ages = triggers
    .map((t) => t.ts - t.tl.firstSwapAt)
    .filter((a) => Number.isFinite(a));
  const medianAge = ages.length ? median(ages) : 300;

  const control = [];
  for (const tl of cohort) {
    if (!hypothesis.eligible(tl)) continue;
    if (!tl.firstSwapAt) continue;
    const ts = tl.firstSwapAt + medianAge;
    const ctx = ctxOf(tl, ts);
    if (!ctx) continue;
    control.push({ tl, ts, minute: medianAge / 60, ctx });
  }
  return { triggers: control, medianAge };
}

// --- the run ---------------------------------------------------------------

/**
 * Evaluate one hypothesis over one cohort at one horizon.
 *
 * Produces the signal, both controls, and the ladder for each — everything
 * SPEC IX.2 asks a per-hypothesis report to contain.
 */
function evaluateCohort(cohort, hypothesis, horizon, params, exitRule, ctxOf, momentumTriggersOf) {
  const triggers = collectTriggers(cohort, hypothesis, params, ctxOf);
  const opts = { residualiseOnPrice: !!hypothesis.residualise };

  const signal = evaluateLadder(triggers, horizon.seconds, exitRule, opts);

  const timing = timingControl(cohort, hypothesis, triggers, horizon.seconds, exitRule, ctxOf);
  const timingLadder = evaluateLadder(timing.triggers, horizon.seconds, exitRule);

  const momentumLadder = evaluateLadder(momentumTriggersOf(cohort), horizon.seconds, exitRule);

  const at = (ladder) => ladder.find((r) => r.size === BENCHMARK_SIZE_USD) || ladder[0];
  const bench = at(signal);
  const benchTiming = at(timingLadder);
  const benchMomentum = at(momentumLadder);

  const v = verdict({
    signal: bench.summary,
    timingControl: benchTiming.summary,
    momentumControl: benchMomentum.summary,
    fillRate: bench.fillRate,
  });

  return {
    horizon: horizon.label,
    triggered: triggers.length,
    medianTriggerAgeS: triggers.length ? median(triggers.map((t) => t.ts - t.tl.firstSwapAt)) : NaN,
    ladder: signal,
    benchmark: bench,
    timingControl: benchTiming,
    momentumControl: benchMomentum,
    medianTimingAgeS: timing.medianAge,
    pValue: medianPValue(
      // p-values are computed on the benchmark rung only; one per hypothesis is
      // what the FDR correction is budgeted for.
      triggers.length
        ? evaluateLadderObservations(triggers, horizon.seconds, exitRule, BENCHMARK_SIZE_USD)
        : []
    ),
    ...v,
  };
}

/** Observations at one rung, for the p-value. Kept separate to avoid re-running the ladder. */
function evaluateLadderObservations(triggers, horizonSeconds, exitRule, size) {
  const obs = [];
  for (const t of triggers) {
    const pos = simulatePosition(t.tl, t.ts, horizonSeconds, size, exitRule);
    if (pos.filled) obs.push({ token: t.tl.launch, value: pos.netReturn });
  }
  return obs;
}

/**
 * Run one hypothesis end to end.
 *
 * The fit/freeze discipline lives here and nowhere else: thresholds are derived
 * from **train only**, then the identical parameter object is handed to the
 * holdout evaluation. There is no code path by which a holdout number can
 * influence a threshold.
 */
export function runHypothesis(hypothesis, timelines, { exitRuleId = "hold" } = {}) {
  const ctxOf = makeContextCache();
  const exitRule = EXIT_BY_ID[exitRuleId] || EXIT_RULES.horizon;

  // The momentum control is the same rule for everyone, so its triggers are
  // computed once per cohort and shared.
  const momentumCache = new Map();
  const momentumTriggersOf = (cohort) => {
    if (momentumCache.has(cohort)) return momentumCache.get(cohort);
    const t = collectTriggers(cohort, C2, null, ctxOf);
    momentumCache.set(cohort, t);
    return t;
  };

  const out = {
    id: hypothesis.id,
    tier: hypothesis.tier,
    title: hypothesis.title,
    rationale: hypothesis.rationale,
    falsifier: hypothesis.falsifier,
    residualised: !!hypothesis.residualise,
    exitRuleId,
    results: [],
  };

  for (const horizon of HORIZONS) {
    /**
     * Cohort per horizon, not per run.
     *
     * A rule tested at 24h must be tested on launches whose 24 hours actually
     * exist in the tape. `MAX_TRIGGER_AGE_S` of slack covers the latest a rule
     * is allowed to fire, so every hypothesis is judged on the same population
     * at a given horizon and cross-hypothesis comparison stays meaningful.
     */
    const split = timeSplit(timelines, TRAIN_FRACTION, {
      minForwardS: horizon.seconds + MAX_TRIGGER_AGE_S,
    });

    // Refit for each horizon's cohort — on TRAIN only, then frozen. There is no
    // code path by which a holdout number can reach a threshold.
    const params = hypothesis.fit
      ? hypothesis.fit(split.train, (tl, ageS = 300) => ctxOf(tl, tl.firstSwapAt + ageS))
      : null;

    out.results.push({
      horizon: horizon.label,
      params,
      cohort: {
        train: split.train.length,
        holdout: split.holdout.length,
        censoredOut: split.censoredOut,
      },
      train: evaluateCohort(split.train, hypothesis, horizon, params, exitRule, ctxOf, momentumTriggersOf),
      holdout: evaluateCohort(split.holdout, hypothesis, horizon, params, exitRule, ctxOf, momentumTriggersOf),
    });
  }
  return out;
}

/**
 * A2 — exit-rule sweep.
 *
 * Entry is held fixed (unconditional, at a standard age) and only the exit
 * varies, so the comparison isolates the exit. Every traded launch contributes,
 * which makes this the largest effective sample in the project.
 */
export function runExitSweep(timelines, { horizon = HORIZONS.find((h) => h.label === "1h"), entryAgeS = 300 } = {}) {
  const ctxOf = makeContextCache();
  const split = timeSplit(timelines, TRAIN_FRACTION, {
    minForwardS: horizon.seconds + MAX_TRIGGER_AGE_S,
  });
  const entry = {
    id: "A2-entry",
    tier: "A",
    eligible: (tl) => tl.firstSwapAt > 0 && tl.swaps.length > 0,
    trigger: (tl) => ({ minute: entryAgeS / 60, ts: tl.firstSwapAt + entryAgeS }),
  };

  const rows = [];
  for (const [id, rule] of Object.entries(EXIT_BY_ID)) {
    const row = { exitRuleId: id, cohorts: {} };
    for (const name of ["train", "holdout"]) {
      const triggers = collectTriggers(split[name], entry, null, ctxOf);
      const ladder = evaluateLadder(triggers, horizon.seconds, rule);
      row.cohorts[name] = ladder.find((r) => r.size === BENCHMARK_SIZE_USD) || ladder[0];
      row.cohorts[`${name}Ladder`] = ladder;
    }
    rows.push(row);
  }
  return {
    horizon: horizon.label,
    entryAgeS,
    rows,
    cohort: { train: split.train.length, holdout: split.holdout.length, censoredOut: split.censoredOut },
  };
}

export {
  SIZE_LADDER,
  BENCHMARK_SIZE_USD,
  HORIZONS,
  GAS_ROUND_TRIP_USD,
  MIN_SAMPLES,
  MIN_DISTINCT_TOKENS,
  median,
};
