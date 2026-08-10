#!/usr/bin/env node
// @ts-nocheck
/**
 * Entity intelligence — the pre-registered hypothesis batch.
 *
 * The creator result (FINDINGS.md §9) said something narrow but useful: the
 * predictive information about a launch is not in its price tape, it is in the
 * *entities* attached to it, and it exists before the outcome. This file tests
 * that family systematically instead of one member of it.
 *
 * ## The register is frozen before anything is measured
 *
 * Every feature below is defined here, in code, with its threshold, its window
 * and its direction, before a single AUC is computed. That matters more than
 * usual: this is a batch of ~25 correlated features over a population with a
 * 10% base rate, and picking the best one afterwards would manufacture a
 * discovery with near-certainty. The evaluation applies Benjamini–Hochberg
 * across the whole register and carries a NULL control throughout.
 *
 * ## What is deliberately NOT here
 *
 * - `N = 5` and `N = 10` first-buyer variants. Only 24% and 16% of launches
 *   ever reach that many distinct buyers, and the median wait is 38 and 100
 *   blocks — past the point where the measured latency decay has already
 *   removed the edge. They cannot be traded, so they are not tested.
 * - Funder reputation. It needs `native_transfer`, which `tools/funding.ts`
 *   populates out of band. Registered in `FUNDER_REGISTER` and skipped with a
 *   stated reason until that table exists, rather than silently returning zeros
 *   — a feature that is constant zero scores AUC 0.5 and looks like an honest
 *   null when it is actually an absent input.
 *
 * ## Chronology
 *
 * Identical discipline to `winners.ts`: an entity is credited with a prior
 * result only once that prior launch's label window closed *before* the current
 * launch's first swap. Everything else is a variation on how that credit is
 * summarised.
 */

import { spotFromSqrt, orientation } from "./fills.ts";
import { outcome, EARLY_BLOCKS, WIN_THRESHOLD, LABEL_HORIZON_S } from "./winners.ts";

/** Wallets/creators at or above this prior win rate count as "proven". */
export const PROVEN_RATE = 0.34;

/**
 * Shrinkage weight for the Bayesian creator rate, in pseudo-launches.
 *
 * Fixed at 5 and NOT tuned. Its only job is to stop `1 win / 1 launch = 100%`
 * outranking `12 wins / 30 launches = 40%`; the exact value is not the
 * hypothesis and sweeping it would be threshold mining.
 */
export const SHRINK_K = 5;

/** Prior mean for the shrinkage — the unconditional winner rate, ~10%. */
export const SHRINK_PRIOR = 0.10;

/** Recency windows for "form", frozen. */
export const FORM_WINDOWS = [3, 5, 10];

// --- chronological ledger ---------------------------------------------------

/**
 * Walk launches in first-swap order, maintaining creator and wallet histories.
 *
 * Returns, per launch, a snapshot of every entity statistic as it stood at that
 * launch's first swap. Retirement into the ledger happens only when a prior
 * launch's label window closed strictly earlier, which is the whole
 * point-in-time guarantee.
 */
export function buildEntityLedger(tls, { horizon = LABEL_HORIZON_S, earlyBlocks = EARLY_BLOCKS } = {}) {
  const ordered = [...tls].sort((a, b) => a.firstSwapAt - b.firstSwapAt);

  /** creator -> { launches, wins, recent: [0|1, …] most-recent-last } */
  const creators = new Map();
  /** wallet -> { early, wins, recent: [] } */
  const wallets = new Map();

  const pending = [];
  let head = 0;
  const snaps = new Map();

  /** Distinct buyers visible by the entry-decision block, with their USD. */
  const earlyBuyersOf = (tl) => {
    const fb = tl.swaps[0].block;
    const usdBy = new Map();
    const order = [];
    for (const s of tl.swaps) {
      if (s.block > fb + earlyBlocks - 1) break;
      if (!s.isBuy) continue;
      if (!usdBy.has(s.origin)) order.push(s.origin);
      usdBy.set(s.origin, (usdBy.get(s.origin) || 0) + s.usd);
    }
    return { usdBy, order };
  };

  /** First `n` distinct buyers regardless of block, plus the block reached. */
  const firstNBuyers = (tl, n) => {
    const seen = [];
    let block = null;
    for (const s of tl.swaps) {
      if (!s.isBuy) continue;
      if (seen.includes(s.origin)) continue;
      seen.push(s.origin);
      if (seen.length === n) {
        block = s.block;
        break;
      }
    }
    return { buyers: seen, block };
  };

  const push = (m, key, won, isWallet, extra = {}) => {
    const e =
      m.get(key) ||
      (isWallet
        ? { early: 0, wins: 0, recent: [], pnl: 0, lastAt: 0, lastWinAt: 0, peaks: [] }
        : { launches: 0, wins: 0, recent: [], pnl: 0, lastAt: 0, lastWinAt: 0, peaks: [] });
    if (isWallet) e.early += 1;
    else e.launches += 1;
    if (won) e.wins += 1;
    e.recent.push(won ? 1 : 0);
    if (e.recent.length > 20) e.recent.shift();
    // Realised outcome history, for the batch-2 return and recency features.
    if (Number.isFinite(extra.peak)) {
      e.peaks.push(extra.peak);
      if (e.peaks.length > 50) e.peaks.shift();
    }
    if (extra.at) {
      e.lastAt = Math.max(e.lastAt, extra.at);
      if (won) e.lastWinAt = Math.max(e.lastWinAt, extra.at);
    }
    m.set(key, e);
  };

  /** Trailing run of identical outcomes: +n for n wins, -n for n losses. */
  const streakOf = (e) => {
    if (!e || !e.recent.length) return 0;
    const last = e.recent[e.recent.length - 1];
    let k = 0;
    for (let i = e.recent.length - 1; i >= 0 && e.recent[i] === last; i--) k++;
    return last ? k : -k;
  };
  const medianOf = (xs) => {
    if (!xs || !xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    return s.length % 2 ? s[s.length >> 1] : (s[(s.length >> 1) - 1] + s[s.length >> 1]) / 2;
  };

  const rateOf = (e, isWallet) => {
    const n = isWallet ? e?.early : e?.launches;
    return n > 0 ? e.wins / n : 0;
  };
  const formOf = (e, w) => {
    if (!e || !e.recent.length) return 0;
    const tail = e.recent.slice(-w);
    return tail.reduce((a, b) => a + b, 0) / tail.length;
  };

  for (const tl of ordered) {
    while (head < pending.length && pending[head].settleAt < tl.firstSwapAt) {
      const p = pending[head++];
      push(creators, p.creator, p.won, false, { peak: p.peak, at: p.settleAt });
      for (const w of p.buyers) push(wallets, w, p.won, true, { peak: p.peak, at: p.settleAt });
    }

    const { usdBy, order } = earlyBuyersOf(tl);
    const c = creators.get(tl.creator);

    // --- buyer statistics over the entry-decision window
    const rates = order.map((w) => rateOf(wallets.get(w), true));
    const known = order.filter((w) => wallets.has(w));
    const proven = order.filter((w) => rateOf(wallets.get(w), true) >= PROVEN_RATE);
    const totalUsd = [...usdBy.values()].reduce((a, b) => a + b, 0);
    const smartUsd = proven.reduce((a, w) => a + (usdBy.get(w) || 0), 0);
    const sorted = [...rates].sort((a, b) => a - b);
    const med = sorted.length ? sorted[sorted.length >> 1] : 0;

    // --- the N=3 variant, on its own (later) decision block
    const n3 = firstNBuyers(tl, 3);
    const rates3 = n3.buyers.map((w) => rateOf(wallets.get(w), true));

    snaps.set(tl.launch, {
      // creator
      creatorLaunches: c?.launches ?? 0,
      creatorWins: c?.wins ?? 0,
      creatorRate: rateOf(c, false),
      creatorRateShrunk:
        c && c.launches > 0 ? (c.wins + SHRINK_PRIOR * SHRINK_K) / (c.launches + SHRINK_K) : SHRINK_PRIOR,
      creatorForm3: formOf(c, 3),
      creatorForm5: formOf(c, 5),
      creatorForm10: formOf(c, 10),
      // buyers, entry-window
      nEarlyBuyers: order.length,
      nKnownBuyers: known.length,
      nProvenBuyers: proven.length,
      bestBuyerRate: rates.length ? Math.max(...rates) : 0,
      meanBuyerRate: rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : 0,
      medianBuyerRate: med,
      fracBuyersProven: order.length ? proven.length / order.length : 0,
      smartMoneyShareUsd: totalUsd > 0 ? smartUsd / totalUsd : 0,
      earlyUsd: totalUsd,
      // buyers, first-3 variant
      best3BuyerRate: rates3.length ? Math.max(...rates3) : 0,
      mean3BuyerRate: rates3.length ? rates3.reduce((a, b) => a + b, 0) / rates3.length : 0,
      n3Block: n3.block,
      n3Reached: n3.buyers.length === 3 ? 1 : 0,

      // --- BATCH 2, pre-registered 2026-08-08 ---------------------------------
      // buyer family
      n3MedianBuyerRate: medianOf(rates3),
      n3ZeroWinBuyers: n3.buyers.filter((w) => (wallets.get(w)?.wins ?? 0) === 0).length,
      n3ProvenShare: n3.buyers.length ? n3.buyers.filter((w) => rateOf(wallets.get(w), true) >= PROVEN_RATE).length / n3.buyers.length : 0,
      n3AggPriorPnl: n3.buyers.reduce((a, w) => a + (wallets.get(w)?.pnl ?? 0), 0),
      n3BestPriorPeak: n3.buyers.reduce((a, w) => Math.max(a, Math.max(0, ...(wallets.get(w)?.peaks ?? [0]))), 0),
      /**
       * Whether one buyer carries the group's reputation. 1.0 means a single
       * wallet supplies all of it; near 1/3 means the three are comparable.
       */
      n3Concentration: (() => {
        const sum = rates3.reduce((a, b) => a + b, 0);
        return sum > 0 ? Math.max(...rates3) / sum : 0;
      })(),
      // sequence — does it matter WHICH of the first three is the proven one?
      buyer1Proven: rates3[0] >= PROVEN_RATE ? 1 : 0,
      buyer2Proven: rates3[1] >= PROVEN_RATE ? 1 : 0,
      buyer3Proven: rates3[2] >= PROVEN_RATE ? 1 : 0,

      // creator family
      creatorHasWin: (c?.wins ?? 0) >= 1 ? 1 : 0,
      creatorMedianPriorPeak: medianOf(c?.peaks),
      creatorBestPriorPeak: c?.peaks?.length ? Math.max(...c.peaks) : 0,
      creatorStreak: streakOf(c),
      /**
       * Recency. Negated so that "more recent" is the HIGH value, keeping every
       * registered direction as +1 and making an inverted result a genuine
       * surprise rather than a sign convention.
       */
      creatorRecencyLaunch: c?.lastAt ? -(tl.firstSwapAt - c.lastAt) : -1e9,
      creatorRecencyWin: c?.lastWinAt ? -(tl.firstSwapAt - c.lastWinAt) : -1e9,
    });

    const out = outcome(tl, horizon, earlyBlocks);
    pending.push({
      settleAt: tl.firstSwapAt + horizon,
      creator: tl.creator,
      buyers: order,
      won: out ? out.peak > WIN_THRESHOLD : false,
      peak: out ? out.peak : 0,
    });
  }

  return snaps;
}

// --- the frozen register ----------------------------------------------------

/**
 * Every hypothesis in the batch, with its family and expected direction.
 *
 * `dir` is +1 when higher should mean more likely to win. It is declared here
 * so a feature that comes back inverted is visible as a surprise rather than
 * being quietly re-signed to look like a discovery.
 */
export const REGISTER = [
  // A1 — creator reputation (the incumbent)
  { id: "creatorRate", family: "creator", dir: +1, note: "prior win rate — the §9 signal" },
  { id: "creatorRateShrunk", family: "creator", dir: +1, note: "shrunk toward base rate, k=5" },
  { id: "creatorWins", family: "creator", dir: +1, note: "count of prior wins" },

  // A8 — history depth and recent form
  { id: "creatorLaunches", family: "creator-depth", dir: +1, note: "experience, independent of rate" },
  { id: "creatorForm3", family: "creator-form", dir: +1, note: "last 3 launches" },
  { id: "creatorForm5", family: "creator-form", dir: +1, note: "last 5 launches" },
  { id: "creatorForm10", family: "creator-form", dir: +1, note: "last 10 launches" },

  // A2/A3 — buyer reputation, entry-window
  { id: "bestBuyerRate", family: "buyer", dir: +1, note: "max prior win rate among early buyers" },
  { id: "meanBuyerRate", family: "buyer", dir: +1, note: "mean prior win rate" },
  { id: "medianBuyerRate", family: "buyer", dir: +1, note: "median prior win rate" },
  { id: "fracBuyersProven", family: "buyer", dir: +1, note: "share of early buyers above 34%" },

  // A5 — experience counts
  { id: "nKnownBuyers", family: "buyer-count", dir: +1, note: "early buyers with any prior launch" },
  { id: "nProvenBuyers", family: "buyer-count", dir: +1, note: "early buyers above 34%" },
  { id: "nEarlyBuyers", family: "buyer-count", dir: +1, note: "distinct early buyers (control)" },

  // A4 — smart-money share
  { id: "smartMoneyShareUsd", family: "smart-money", dir: +1, note: "share of early USD from proven wallets" },
  { id: "earlyUsd", family: "smart-money", dir: +1, note: "raw early USD (control for the above)" },

  // A2 — the only viable first-N variant
  { id: "best3BuyerRate", family: "buyer-n3", dir: +1, note: "max rate over first 3 distinct buyers" },
  { id: "mean3BuyerRate", family: "buyer-n3", dir: +1, note: "mean rate over first 3 distinct buyers" },
];

/**
 * Batch 2 — pre-registered 2026-08-08, after batch 1 reported.
 *
 * Recorded as a separate list so the cumulative hypothesis count stays visible:
 * this is register 2 of 2, bringing the entity total to
 * `REGISTER.length + REGISTER_V2.length`. FDR is applied across batch 2 on its
 * own, and the cumulative count is reported alongside — pretending these were
 * all registered at once would understate the search, and pretending batch 1
 * never happened would understate it further.
 */
export const REGISTER_V2 = [
  // buyer family — the priority, since best3BuyerRate is the strongest recorder
  { id: "n3MedianBuyerRate", family: "buyer-n3", dir: +1, note: "median rate over first 3" },
  { id: "n3ZeroWinBuyers", family: "buyer-n3", dir: -1, note: "count with NO prior win — negative screen" },
  { id: "n3ProvenShare", family: "buyer-n3", dir: +1, note: "fraction of first 3 above 34%" },
  { id: "n3AggPriorPnl", family: "buyer-pnl", dir: +1, note: "aggregate prior realised PnL" },
  { id: "n3BestPriorPeak", family: "buyer-pnl", dir: +1, note: "best prior peak return among first 3" },
  { id: "n3Concentration", family: "buyer-shape", dir: +1, note: "does one buyer carry the group" },
  { id: "buyer1Proven", family: "buyer-seq", dir: +1, note: "is the FIRST buyer proven" },
  { id: "buyer2Proven", family: "buyer-seq", dir: +1, note: "is the SECOND buyer proven" },
  { id: "buyer3Proven", family: "buyer-seq", dir: +1, note: "is the THIRD buyer proven" },

  // creator family
  { id: "creatorHasWin", family: "creator-v2", dir: +1, note: "binary: any prior win" },
  { id: "creatorMedianPriorPeak", family: "creator-v2", dir: +1, note: "median prior peak return" },
  { id: "creatorBestPriorPeak", family: "creator-v2", dir: +1, note: "best prior peak return" },
  { id: "creatorStreak", family: "creator-v2", dir: +1, note: "+n consecutive wins, -n losses" },
  { id: "creatorRecencyLaunch", family: "creator-v2", dir: +1, note: "negated seconds since last launch" },
  { id: "creatorRecencyWin", family: "creator-v2", dir: +1, note: "negated seconds since last win" },
];

/**
 * A6 — funder reputation. Registered, not yet runnable.
 *
 * Kept visible rather than deleted so the hypothesis count stays honest and so
 * it is obvious what is missing rather than appearing as a null result.
 */
export const FUNDER_REGISTER = [
  { id: "funderWinRate", family: "funder", dir: +1, note: "prior win rate of the wallets funding early buyers" },
  { id: "funderPriorWins", family: "funder", dir: +1, note: "count of prior wins across funders" },
  { id: "sameFunderClusterSize", family: "funder", dir: +1, note: "early buyers sharing one funding source" },
];

/**
 * A7 — creator x buyer interaction, evaluated as a 2x2 contingency rather than
 * an AUC. The question is not "does it rank" but "are the two signals the same
 * information", and a bucket table answers that directly.
 */
export function interactionBuckets(rows) {
  const key = (r) => {
    const c = r.f.creatorLaunches > 0 && r.f.creatorRate >= PROVEN_RATE;
    const b = r.f.bestBuyerRate >= PROVEN_RATE;
    return `${c ? "creator+" : "creator-"} ${b ? "buyer+" : "buyer-"}`;
  };
  const g = new Map();
  for (const r of rows) {
    const k = key(r);
    const e = g.get(k) || { n: 0, wins: 0 };
    e.n += 1;
    if (r.won) e.wins += 1;
    g.set(k, e);
  }
  return [...g.entries()]
    .map(([k, v]) => ({ bucket: k, n: v.n, winRate: v.n ? v.wins / v.n : NaN }))
    .sort((a, b) => b.winRate - a.winRate);
}

/** Attach the registered features to a labelled row set. */
export function buildEntityTable(tls, ledger, { horizon = LABEL_HORIZON_S } = {}) {
  const rows = [];
  for (const tl of tls) {
    const out = outcome(tl, horizon, EARLY_BLOCKS);
    if (!out) continue;
    const f = ledger.get(tl.launch);
    if (!f) continue;

    // Information-free control, carried through the whole protocol.
    let h = 0;
    for (let i = 0; i < tl.launch.length; i++) h = (h * 31 + tl.launch.charCodeAt(i)) >>> 0;

    rows.push({
      launch: tl.launch,
      creator: tl.creator,
      firstSwapAt: tl.firstSwapAt,
      won: out.peak > WIN_THRESHOLD,
      peak: out.peak,
      f: { ...f, NULL_control: h % 1000 },
    });
  }
  return rows.sort((a, b) => a.firstSwapAt - b.firstSwapAt);
}

export { outcome, EARLY_BLOCKS, WIN_THRESHOLD, LABEL_HORIZON_S };
