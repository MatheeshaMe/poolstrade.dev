#!/usr/bin/env node
// @ts-nocheck
/**
 * Statistics (SPEC Part VIII).
 *
 * One fact governs this entire file: **you do not have 450,000 swaps of
 * evidence, you have about ten tokens of evidence.** The top launch is a
 * quarter of all trading and the top nine are two thirds. Resampling trades
 * treats those as independent draws, which shrinks every confidence interval by
 * roughly the square root of a lie.
 *
 * So every interval here resamples **tokens**, never trades, and every verdict
 * is read off the **median**, never the mean — because the return distribution
 * has a p25 of −48% and a mean dragged positive by single outliers, and a
 * bootstrap CI of that mean is not calibrated for anything.
 */

/** A result needs this many observations before it is allowed to speak. */
export const MIN_SAMPLES = Number(process.env.RESEARCH_MIN_SAMPLES || 30);

/** …and this many *distinct tokens*, which is the sample size that is real. */
export const MIN_DISTINCT_TOKENS = Number(process.env.RESEARCH_MIN_TOKENS || 15);

/** Tail fraction trimmed from each end for the winsorised mean. */
const WINSOR = 0.05;

// --- primitives ------------------------------------------------------------

export const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

export function median(xs) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function quantile(xs, q) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))];
}

/**
 * Winsorised mean: clamp the tails rather than drop them.
 *
 * The mean of this population is uninformative because one token returned
 * +900%. Winsorising keeps every observation — including the fact that the
 * outlier was positive — without letting one token set the answer.
 */
export function winsorisedMean(xs, frac = WINSOR) {
  if (xs.length < 3) return mean(xs);
  const s = [...xs].sort((a, b) => a - b);
  const k = Math.floor(s.length * frac);
  const lo = s[k];
  const hi = s[s.length - 1 - k];
  return mean(s.map((x) => (x < lo ? lo : x > hi ? hi : x)));
}

/** Deterministic xorshift32, so two runs over the same data agree exactly. */
function rng(seed = 42) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 1_000_000) / 1_000_000;
  };
}

// --- the bootstrap that matters --------------------------------------------

/**
 * Token-level block bootstrap.
 *
 * `observations` is `[{ token, value }]`. Each resample draws **tokens** with
 * replacement and takes every observation belonging to the drawn token as a
 * block. A token contributing 400 triggers therefore moves the interval as one
 * unit of evidence, which is what it is.
 *
 * Compare with resampling the 400 rows individually, which is what the previous
 * harness did: that produces an interval roughly 20× too narrow and will
 * confidently report an edge that does not exist.
 */
export function tokenBootstrap(observations, statFn, { iterations = 2000, alpha = 0.05, seed = 42 } = {}) {
  const byToken = new Map();
  for (const o of observations) {
    let arr = byToken.get(o.token);
    if (!arr) byToken.set(o.token, (arr = []));
    arr.push(o.value);
  }
  const tokens = [...byToken.values()];
  if (tokens.length < 2) return { lo: NaN, hi: NaN, distinctTokens: tokens.length };

  const rand = rng(seed);
  const stats = [];
  for (let i = 0; i < iterations; i++) {
    const pooled = [];
    for (let t = 0; t < tokens.length; t++) {
      const block = tokens[Math.floor(rand() * tokens.length)];
      for (let j = 0; j < block.length; j++) pooled.push(block[j]);
    }
    const s = statFn(pooled);
    if (Number.isFinite(s)) stats.push(s);
  }
  if (!stats.length) return { lo: NaN, hi: NaN, distinctTokens: tokens.length };
  stats.sort((a, b) => a - b);
  return {
    lo: stats[Math.floor((alpha / 2) * stats.length)],
    hi: stats[Math.min(stats.length - 1, Math.floor((1 - alpha / 2) * stats.length))],
    distinctTokens: tokens.length,
  };
}

/**
 * Summarise a set of per-trade outcomes.
 *
 * `observations` is `[{ token, value }]`. The headline number is the median and
 * its token-bootstrap interval; mean and winsorised mean come along because
 * their disagreement is itself diagnostic — a positive mean with a negative
 * median means one token is carrying the result.
 */
export function summarize(observations) {
  const values = observations.map((o) => o.value);
  const ciMedian = tokenBootstrap(observations, median);
  const ciWinsor = tokenBootstrap(observations, (xs) => winsorisedMean(xs));

  return {
    n: values.length,
    distinctTokens: ciMedian.distinctTokens,
    median: median(values),
    mean: mean(values),
    winsorMean: winsorisedMean(values),
    p25: quantile(values, 0.25),
    p75: quantile(values, 0.75),
    hitRate: values.length ? values.filter((v) => v > 0).length / values.length : NaN,
    ciMedianLow: ciMedian.lo,
    ciMedianHigh: ciMedian.hi,
    ciWinsorLow: ciWinsor.lo,
    ciWinsorHigh: ciWinsor.hi,
  };
}

// --- verdicts --------------------------------------------------------------

/**
 * The verdict rule of SPEC VIII.5, unabridged.
 *
 * Every clause has to hold. "Insufficient evidence" is the expected answer and
 * carries no shame; the failure mode this guards against is a rule that clears
 * one clause loudly and quietly fails three others.
 */
export function verdict({ signal, timingControl, momentumControl, fillRate }) {
  const reasons = [];

  if (signal.n < MIN_SAMPLES) reasons.push(`n=${signal.n} < ${MIN_SAMPLES}`);
  if (signal.distinctTokens < MIN_DISTINCT_TOKENS)
    reasons.push(`${signal.distinctTokens} tokens < ${MIN_DISTINCT_TOKENS}`);
  if (reasons.length) return { verdict: "INSUFFICIENT EVIDENCE", reasons };

  const checks = [
    [signal.median > 0, "median ≤ 0"],
    [signal.winsorMean > 0, "winsorised mean ≤ 0"],
    [signal.ciMedianLow > 0, "median CI includes 0"],
    [!timingControl || signal.median > timingControl.median, "does not beat timing control"],
    [!momentumControl || signal.median > momentumControl.median, "does not beat momentum control"],
    [fillRate >= 0.6, `fill rate ${(fillRate * 100).toFixed(0)}% < 60%`],
  ];
  for (const [ok, why] of checks) if (!ok) reasons.push(why);

  if (!reasons.length) return { verdict: "TRADEABLE", reasons };
  if (signal.ciMedianHigh < 0) return { verdict: "-EV", reasons };
  // A rule that clears the median and both controls but not the interval is a
  // candidate, not a finding — the difference is whether you would size it.
  if (signal.median > 0 && reasons.length <= 1) return { verdict: "CANDIDATE", reasons };
  return { verdict: "REJECTED", reasons };
}

// --- multiple testing ------------------------------------------------------

/**
 * Benjamini–Hochberg over the registered hypothesis set.
 *
 * With ~10 effective tokens the honest hypothesis budget is about ten. This
 * exists so that budget is *visible* — running forty rules and reporting the
 * best one is the failure this whole harness is built to prevent.
 */
export function benjaminiHochberg(pValues, q = 0.05) {
  const idx = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const m = idx.length;
  let cutoff = -1;
  for (let k = 0; k < m; k++) if (idx[k].p <= ((k + 1) / m) * q) cutoff = k;
  const survives = new Array(m).fill(false);
  for (let k = 0; k <= cutoff; k++) survives[idx[k].i] = true;
  return survives;
}

/**
 * Bootstrap p-value for "the median is ≤ 0", by token.
 *
 * Not a likelihood-ratio anything — just the fraction of token-resamples in
 * which the median failed to clear zero. With ten tokens no p-value here should
 * be read to more than one significant figure.
 */
export function medianPValue(observations, { iterations = 2000, seed = 42 } = {}) {
  const byToken = new Map();
  for (const o of observations) {
    let arr = byToken.get(o.token);
    if (!arr) byToken.set(o.token, (arr = []));
    arr.push(o.value);
  }
  const tokens = [...byToken.values()];
  if (tokens.length < 2) return 1;

  const rand = rng(seed);
  let failures = 0;
  for (let i = 0; i < iterations; i++) {
    const pooled = [];
    for (let t = 0; t < tokens.length; t++) {
      const block = tokens[Math.floor(rand() * tokens.length)];
      for (let j = 0; j < block.length; j++) pooled.push(block[j]);
    }
    if (!(median(pooled) > 0)) failures += 1;
  }
  return failures / iterations;
}

// --- residualising ---------------------------------------------------------

/**
 * Strip same-window price return out of an outcome (SPEC VI.1).
 *
 * Buyers, swaps, volume and imbalance are one collinear factor that is mostly
 * price momentum. Any hypothesis built on them will look like an edge unless
 * the momentum is removed first. This fits `value ~ a + b·priceReturn` by least
 * squares and returns the residuals, so what remains is what the signal knew
 * that price did not already say.
 */
export function residualise(observations) {
  const xs = observations.map((o) => o.priceReturnSameWindow ?? 0);
  const ys = observations.map((o) => o.value);
  const n = xs.length;
  if (n < 3) return observations.map((o) => ({ ...o }));

  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
  }
  const slope = sxx > 0 ? sxy / sxx : 0;
  const intercept = my - slope * mx;

  return observations.map((o, i) => ({
    ...o,
    // The residual is re-centred on the unconditional mean so it stays on the
    // same scale as a return and can be compared with the raw series directly.
    value: ys[i] - (intercept + slope * xs[i]) + my,
  }));
}

/** Spearman rank correlation — used by the collinearity audit. */
export function spearman(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return NaN;
  const rank = (v) => {
    const idx = v.slice(0, n).map((x, i) => ({ x, i })).sort((p, q) => p.x - q.x);
    const r = new Array(n);
    let i = 0;
    while (i < idx.length) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1].x === idx[i].x) j += 1;
      const avg = (i + j) / 2 + 1;
      for (let k = i; k <= j; k++) r[idx[k].i] = avg;
      i = j + 1;
    }
    return r;
  };
  const ra = rank(a);
  const rb = rank(b);
  const ma = mean(ra);
  const mb = mean(rb);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (ra[i] - ma) * (rb[i] - mb);
    da += (ra[i] - ma) ** 2;
    db += (rb[i] - mb) ** 2;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : NaN;
}
