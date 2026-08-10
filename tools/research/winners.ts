#!/usr/bin/env node
// @ts-nocheck
/**
 * The separability study: can the winners be recognised before they win?
 *
 * This asks a different question from the rest of the harness. Everything else
 * asks "what is the return of rule X". This asks only:
 *
 *   > Given information available in the first few blocks of a launch, are the
 *   > launches that go on to spike distinguishable from the ones that do not?
 *
 * If the answer is no, the taker side of this market is not worth further
 * effort. If the answer is yes, *then* it is worth building a strategy — and
 * not before.
 *
 * ## Why discrimination, not return
 *
 * The metric is AUC (the Mann–Whitney statistic): the probability that a
 * randomly chosen winner scores above a randomly chosen loser. 0.5 is
 * worthless, 1.0 is perfect. It is used here because it is invariant to the
 * base rate, needs no cost model, and cannot be flattered by position sizing —
 * so it isolates "is there information" from "can it be traded", which are
 * separate questions that a return metric silently merges.
 *
 * ## The label
 *
 * `peak > +50%` within the horizon, not `close > +50%`. Two reasons: the peak
 * is the tradeable event (a spike you could have exited into, given the
 * drawdown stop that already works), and it is 9.7% of launches rather than
 * 2.3%, which is the difference between a study with power and one without.
 * Close-based labels are reported alongside.
 *
 * ## The trap this file is built around
 *
 * Wallet reputation — "has this buyer won before?" — is the whole point and is
 * also the easiest look-ahead in the project. A wallet is only credited with a
 * prior win once that prior launch's outcome window has **closed before the
 * current launch began**. Crediting it any earlier means labelling a buyer
 * "proven" using a result that had not happened yet, which will produce a
 * spectacular AUC and no tradeable edge whatsoever.
 */

import { spotFromSqrt, orientation } from "./fills.ts";
import { preTradeConcentration } from "./features.ts";
import { quantile } from "./stats.ts";

/** Blocks from first swap that count as "early". Median launch has 1 swap here. */
export const EARLY_BLOCKS = Number(process.env.RESEARCH_EARLY_BLOCKS || 3);

/** A launch is a winner if its price ever exceeds this multiple within the horizon. */
export const WIN_THRESHOLD = Number(process.env.RESEARCH_WIN_THRESHOLD || 0.5);

/** Horizon over which the win label is decided, and after which it is knowable. */
export const LABEL_HORIZON_S = Number(process.env.RESEARCH_LABEL_HORIZON_S || 3600);

// --- labels ----------------------------------------------------------------

/**
 * Peak and closing gross return within `horizon` of first swap.
 *
 * Computed from `sqrtPriceX96` rather than `priceUSD` so it is the pool's own
 * price and not a derived quote that may carry its own staleness.
 */
export function outcome(tl, horizon = LABEL_HORIZON_S, earlyBlocks = EARLY_BLOCKS) {
  const o = orientation(tl);
  const t0 = tl.firstSwapAt;
  const fb = tl.swaps[0].block;
  const lastEarlyBlock = fb + earlyBlocks - 1;

  /**
   * The label starts where the feature window ends. This is not a detail.
   *
   * Measuring the peak from the first print means the price impact of the
   * early buys — which are themselves features — is part of the label. A large
   * buy in block 1 moves a thin pool tens of percent on its own, so
   * `earlyBuyUsd` would "predict" a >50% peak that it in fact *created*. That
   * confound alone produced AUC 0.62 for early size before this split existed.
   *
   * So `p0` is the price the pool was left at after the early window closed,
   * and only prints strictly after it count toward the peak.
   */
  let p0 = 0;
  for (const s of tl.swaps) {
    if (s.block > lastEarlyBlock) break;
    const p = spotFromSqrt(s.sqrtPriceX96, o);
    if (p > 0) p0 = p;
  }
  if (!(p0 > 0)) return null;

  let peak = p0;
  let close = p0;
  let seen = false;
  for (const s of tl.swaps) {
    if (s.block <= lastEarlyBlock) continue;
    if (s.ts > t0 + horizon) break;
    const p = spotFromSqrt(s.sqrtPriceX96, o);
    if (p > 0) {
      if (p > peak) peak = p;
      close = p;
      seen = true;
    }
  }
  // No print after the early window: the launch never traded again, which is a
  // genuine outcome (a loser), not a missing label.
  return { peak: peak / p0 - 1, close: close / p0 - 1, hadPrintsAfterEarly: seen };
}

// --- chronological wallet and creator reputation ---------------------------

/**
 * Build point-in-time reputation for every early buyer and every creator.
 *
 * Launches are walked in order of first swap. Before scoring launch L, every
 * earlier launch whose label horizon closed **strictly before L's first swap**
 * is retired into the reputation tables. Nothing else is ever credited.
 *
 * The returned map is keyed by launch id and holds the reputation as it stood
 * at that launch's first swap — never after.
 */
export function buildReputation(tls, { horizon = LABEL_HORIZON_S, earlyBlocks = EARLY_BLOCKS } = {}) {
  const ordered = [...tls].sort((a, b) => a.firstSwapAt - b.firstSwapAt);

  /** wallet -> { early: n, wins: n } from launches already settled. */
  const wallet = new Map();
  /** creator -> { launches: n, wins: n } from launches already settled. */
  const creator = new Map();

  // Launches waiting for their outcome window to close, in settle order.
  const pending = [];
  let pendingIdx = 0;
  const snapshots = new Map();

  const earlyBuyersOf = (tl) => {
    const fb = tl.swaps[0].block;
    const set = new Set();
    for (const s of tl.swaps) {
      if (s.block > fb + earlyBlocks - 1) break;
      if (s.isBuy) set.add(s.origin);
    }
    return set;
  };

  for (const tl of ordered) {
    // Retire everything that finished before this launch started.
    while (pendingIdx < pending.length && pending[pendingIdx].settleAt < tl.firstSwapAt) {
      const p = pending[pendingIdx++];
      for (const w of p.buyers) {
        const e = wallet.get(w) || { early: 0, wins: 0 };
        e.early += 1;
        if (p.won) e.wins += 1;
        wallet.set(w, e);
      }
      if (p.creator) {
        const c = creator.get(p.creator) || { launches: 0, wins: 0 };
        c.launches += 1;
        if (p.won) c.wins += 1;
        creator.set(p.creator, c);
      }
    }

    const buyers = earlyBuyersOf(tl);
    let best = null;
    let totalEarly = 0;
    let totalWins = 0;
    let nProven = 0;
    for (const w of buyers) {
      const e = wallet.get(w);
      if (!e) continue;
      totalEarly += e.early;
      totalWins += e.wins;
      if (e.wins > 0) nProven += 1;
      const rate = e.early > 0 ? e.wins / e.early : 0;
      if (!best || rate > best.rate || (rate === best.rate && e.wins > best.wins))
        best = { rate, wins: e.wins, early: e.early };
    }

    const c = creator.get(tl.creator);
    snapshots.set(tl.launch, {
      nEarlyBuyers: buyers.size,
      walletPriorEarly: totalEarly,
      walletPriorWins: totalWins,
      walletWinRate: totalEarly > 0 ? totalWins / totalEarly : 0,
      bestWalletWinRate: best ? best.rate : 0,
      bestWalletWins: best ? best.wins : 0,
      nProvenWallets: nProven,
      /** Share of this launch's early buyers that have any prior win. */
      provenShare: buyers.size > 0 ? nProven / buyers.size : 0,
      creatorPriorLaunches: c ? c.launches : 0,
      creatorPriorWins: c ? c.wins : 0,
      creatorWinRate: c && c.launches > 0 ? c.wins / c.launches : 0,
    });

    const out = outcome(tl, horizon);
    pending.push({
      settleAt: tl.firstSwapAt + horizon,
      buyers,
      creator: tl.creator,
      won: out ? out.peak > WIN_THRESHOLD : false,
    });
  }

  return snapshots;
}

// --- first-block features --------------------------------------------------

/**
 * Everything observable in the first `EARLY_BLOCKS` blocks, plus state that is
 * fixed before the first trade.
 *
 * Nothing here reads a price after the early window, and nothing reads an
 * aggregate computed at head. `rep` supplies the chronological reputation.
 */
export function earlyFeatures(tl, rep) {
  const o = orientation(tl);
  const fb = tl.swaps[0].block;
  const early = [];
  for (const s of tl.swaps) {
    if (s.block > fb + EARLY_BLOCKS - 1) break;
    early.push(s);
  }

  const buyers = new Set(early.filter((s) => s.isBuy).map((s) => s.origin));
  const buyUsd = early.filter((s) => s.isBuy).reduce((a, s) => a + s.usd, 0);
  const sellUsd = early.filter((s) => !s.isBuy).reduce((a, s) => a + s.usd, 0);
  const first = early[0];

  // LP structure at launch: one wide range or something narrower and stranger.
  let lpWidth = 0;
  let lpPositions = 0;
  let lpProviders = new Set();
  for (const e of tl.liquidityEvents || []) {
    if (e.blockNumber > fb + EARLY_BLOCKS - 1) break;
    if (e.liquidityDelta <= 0n) continue;
    lpPositions += 1;
    lpProviders.add(e.sender);
    lpWidth = Math.max(lpWidth, e.tickUpper - e.tickLower);
  }

  const pre = preTradeConcentration(tl);
  const r = rep || {};

  // Information-free control. If this scores away from 0.5 the study is broken.
  let h = 0;
  for (let i = 0; i < tl.launch.length; i++) h = (h * 31 + tl.launch.charCodeAt(i)) >>> 0;

  return {
    // --- wallet intelligence (the hypothesis under test)
    bestWalletWinRate: r.bestWalletWinRate ?? 0,
    bestWalletWins: r.bestWalletWins ?? 0,
    walletWinRate: r.walletWinRate ?? 0,
    walletPriorWins: r.walletPriorWins ?? 0,
    walletPriorEarly: r.walletPriorEarly ?? 0,
    nProvenWallets: r.nProvenWallets ?? 0,
    provenShare: r.provenShare ?? 0,
    firstBuyerPriorPnl: first ? first.priorRealizedPnl || 0 : 0,
    maxEarlyPriorPnl: early.reduce((a, s) => Math.max(a, s.priorRealizedPnl || 0), 0),

    // --- creator reputation (chronological)
    creatorPriorLaunches: r.creatorPriorLaunches ?? 0,
    creatorPriorWins: r.creatorPriorWins ?? 0,
    creatorWinRate: r.creatorWinRate ?? 0,

    // --- early tape shape
    nEarlySwaps: early.length,
    nEarlyBuyers: buyers.size,
    earlyBuyUsd: buyUsd,
    earlyNetUsd: buyUsd - sellUsd,
    firstBuyUsd: first ? first.usd : 0,
    blocksToFirstSwap: tl.blocksToFirstSwap,

    // --- pre-trade / structural
    feePips: tl.poolFeeStatic,
    initialLiquidityUsd: tl.initialLiquidityUsd,
    preTradeTop5: pre.top5,
    preTradeRecipients: pre.nRecipients,
    isAuction: tl.path === "AUCTION" ? 1 : 0,
    lpTickWidth: lpWidth,
    lpPositions,
    lpProviders: lpProviders.size,

    // --- control
    NULL_control: h % 1000,
  };
}

// --- discrimination --------------------------------------------------------

/**
 * AUC via the Mann–Whitney U statistic, with ties handled by mid-ranks.
 *
 * Rank-based rather than threshold-based, so a feature is judged on its whole
 * ordering rather than on a cut point that could be tuned after the fact.
 */
export function auc(scores, labels) {
  const n = scores.length;
  const idx = scores.map((s, i) => ({ s, y: labels[i] })).sort((a, b) => a.s - b.s);
  const ranks = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && idx[j + 1].s === idx[i].s) j += 1;
    const mid = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[k] = mid;
    i = j + 1;
  }
  let sumPos = 0;
  let nPos = 0;
  for (let k = 0; k < n; k++) {
    if (idx[k].y) {
      sumPos += ranks[k];
      nPos += 1;
    }
  }
  const nNeg = n - nPos;
  if (nPos === 0 || nNeg === 0) return NaN;
  return (sumPos - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

/**
 * Bootstrap CI for an AUC, resampling launches.
 *
 * Each launch is one observation here — unlike the return studies there is no
 * within-token clustering to worry about, because each launch contributes
 * exactly one row.
 */
export function aucCI(scores, labels, { iterations = 1000, alpha = 0.05, seed = 42 } = {}) {
  let state = seed >>> 0 || 1;
  const rand = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 1_000_000) / 1_000_000;
  };
  const n = scores.length;
  const out = [];
  for (let it = 0; it < iterations; it++) {
    const s = new Array(n);
    const y = new Array(n);
    for (let k = 0; k < n; k++) {
      const j = Math.floor(rand() * n);
      s[k] = scores[j];
      y[k] = labels[j];
    }
    const a = auc(s, y);
    if (Number.isFinite(a)) out.push(a);
  }
  if (!out.length) return [NaN, NaN];
  out.sort((a, b) => a - b);
  return [out[Math.floor((alpha / 2) * out.length)], out[Math.min(out.length - 1, Math.floor((1 - alpha / 2) * out.length))]];
}

/** Assemble the labelled feature table for a cohort. */
export function buildTable(tls, rep, { horizon = LABEL_HORIZON_S } = {}) {
  const rows = [];
  for (const tl of tls) {
    const out = outcome(tl, horizon);
    if (!out) continue;
    rows.push({
      launch: tl.launch,
      createdAt: tl.createdAt,
      // Carried explicitly: the walk-forward evaluation orders by first swap,
      // and a missing field makes the comparator return NaN, which silently
      // leaves the table unsorted and turns "later 70%" into "arbitrary 70%".
      firstSwapAt: tl.firstSwapAt,
      won: out.peak > WIN_THRESHOLD,
      wonClose: out.close > WIN_THRESHOLD,
      peak: out.peak,
      close: out.close,
      f: earlyFeatures(tl, rep.get(tl.launch)),
    });
  }
  return rows;
}

export { quantile };
