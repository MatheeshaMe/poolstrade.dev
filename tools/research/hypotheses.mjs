#!/usr/bin/env node
/**
 * The hypotheses.
 *
 * Each one is a claim that can be wrong. That is the only requirement.
 *
 * Contract:
 *   id         short handle, used on the CLI
 *   title      one line
 *   rationale  why anyone would believe this, stated plainly enough to falsify
 *   eligible   which launches this rule could ever apply to
 *   trigger    first moment the rule fires -> { minute, ts } | null
 *
 * `trigger` MUST only read bins[0..k] when returning minute k. Reading the
 * whole array and picking the best moment is the mistake this harness exists
 * to prevent; it will produce spectacular, untradeable results.
 *
 * Thresholds here are first guesses, not tuned values. Tune them on train and
 * read the number off holdout, never the reverse.
 */

import { sumRange } from "./features.mjs";

const hasTape = (tl) => Array.isArray(tl.bins) && tl.bins.length >= 3 && tl.firstSwapAt > 0;

/**
 * H1 — Unique-buyer acceleration.
 *
 * The chat's central claim, reduced to something measurable: it is not the
 * level of participation that matters but its second derivative. Fires when
 * distinct buyers in a minute at least double the prior minute, off a base
 * that is not noise.
 */
export const H1 = {
  id: "H1",
  title: "Unique buyers per minute doubling",
  rationale:
    "Acceleration in distinct participants, not volume, is the earliest sign a launch has left its own orbit. Volume can be one wallet; buyers cannot.",
  eligible: hasTape,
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
 * H2 — Buy pressure flipping and holding.
 *
 * Tests whether a sustained shift in the buy/sell mix leads price, or merely
 * accompanies it. If this is -EV it means by the time the tape looks one-sided
 * the move is already priced, which would be a useful thing to have proven.
 */
export const H2 = {
  id: "H2",
  title: "Buy/sell ratio above 2x for three consecutive minutes",
  rationale:
    "A persistent bid is supposed to distinguish accumulation from churn. Three minutes is long enough to exclude a single sweep.",
  eligible: hasTape,
  trigger(tl) {
    const b = tl.bins;
    let run = 0;
    for (let k = 0; k < Math.min(b.length, 60); k++) {
      const buys = b[k].buys;
      const sells = b[k].sells;
      const ok = buys >= 4 && buys >= 2 * Math.max(sells, 1);
      run = ok ? run + 1 : 0;
      if (run >= 3) return { minute: k, ts: b[k].endTs };
    }
    return null;
  },
};

/**
 * H3 — Auction demand acceleration, pre-pool.
 *
 * The only genuinely pre-price signal on this chain, and the reason the
 * auction path is worth more research attention than the instant path: on
 * Path B, committed capital is observable before a pool exists at all.
 *
 * Note the trigger fires during the auction, but the trade is still filled
 * against the post-migration pool tape, because that is when you could
 * actually have bought.
 */
export const H3 = {
  id: "H3",
  title: "Auction net demand doubling with bidder growth",
  rationale:
    "Committed capital is measurable before any pool exists. If pre-pool demand acceleration predicts post-pool expansion, that is the largest possible head start on this chain.",
  eligible: (tl) => hasTape(tl) && tl.bidBins && tl.bidBins.length >= 3,
  trigger(tl) {
    const b = tl.bidBins;
    for (let k = 2; k < b.length; k++) {
      const prev = b[k - 1].cumNetUsd;
      const cur = b[k].cumNetUsd;
      const bidderGrowth = b[k].cumUniqueBidders - b[k - 2].cumUniqueBidders;
      if (prev > 250 && cur >= 2 * prev && bidderGrowth >= 3)
        return { minute: k, ts: b[k].endTs };
    }
    return null;
  },
};

/**
 * H4 — First already-profitable wallet enters.
 *
 * The corrected version of "smart money is buying". `priorRealizedPnl` is the
 * wallet's realized PnL from swaps that had already settled at that instant,
 * rebuilt chronologically — never the all-history `wallet_pnl` view, which
 * would be labelling wallets smart using the very trade being predicted.
 *
 * If this comes back INCONCLUSIVE it supports the chat's argument directly:
 * profitable wallets are confirming a move, not causing one.
 */
export const H4 = {
  id: "H4",
  title: "First entry by a wallet already up >$1k",
  rationale:
    "Tests whether profitable-wallet participation leads or lags. A null result here is itself the finding: it would mean smart money is confirmation, not cause.",
  eligible: hasTape,
  trigger(tl) {
    const b = tl.bins;
    for (let k = 0; k < Math.min(b.length, 60); k++) {
      if (b[k].smartBuyers >= 1) return { minute: k, ts: b[k].endTs };
    }
    return null;
  },
};

/**
 * H5 — Repeat buyers appearing early.
 *
 * Conviction rather than curiosity: a wallet coming back inside the first
 * minutes has decided something. Cheap to compute and completely independent
 * of price, which makes it a useful control on H1 and H2.
 */
export const H5 = {
  id: "H5",
  title: "Repeat buyers exceed new buyers in a minute",
  rationale:
    "A wallet buying twice inside minutes is expressing conviction, not sampling. Independent of price, so it is a clean control on the momentum rules.",
  eligible: hasTape,
  trigger(tl) {
    const b = tl.bins;
    for (let k = 1; k < Math.min(b.length, 60); k++) {
      if (b[k].repeatBuyers >= 3 && b[k].repeatBuyers > b[k].newBuyers)
        return { minute: k, ts: b[k].endTs };
    }
    return null;
  },
};

/**
 * H6 — Fast first fill.
 *
 * The one legacy-shaped attribute worth keeping, because it is the only signal
 * available on the instant path where creation, pool init and liquidity are
 * atomic and there is no pre-pool window at all. Uses `blocksToFirstSwap`,
 * which the indexer already computes.
 */
export const H6 = {
  id: "H6",
  title: "Pool filled within 50 blocks of going live",
  rationale:
    "On the instant path there is no pre-pool window, so time-to-first-fill is the earliest observable at all. Baseline against which the state rules must justify themselves.",
  eligible: (tl) => hasTape(tl) && tl.blocksToFirstSwap >= 0,
  trigger(tl) {
    if (tl.blocksToFirstSwap > 50) return null;
    const b = tl.bins;
    return b.length ? { minute: 0, ts: b[0].endTs } : null;
  },
};

/**
 * H7 — Volume acceleration with flat price. "Hidden accumulation."
 *
 * The one idea from the attention-engine chat that survives contact with this
 * chain: buying interest building while price has not yet moved. Needs no
 * off-chain data, unlike the other two states in that discussion, both of
 * which describe moves already underway.
 */
export const H7 = {
  id: "H7",
  title: "Volume rising while price is flat",
  rationale:
    "Accumulation before expansion. The only forward-looking state in the attention framing that is testable with on-chain data alone.",
  eligible: hasTape,
  trigger(tl) {
    const b = tl.bins;
    for (let k = 4; k < Math.min(b.length, 60); k++) {
      const recent = sumRange(b, "volumeUsd", k - 1, k + 1);
      const earlier = sumRange(b, "volumeUsd", k - 4, k - 1) / 3 * 2;
      const p0 = b[k - 4].lastPrice;
      const p1 = b[k].lastPrice;
      if (!(p0 > 0) || !(p1 > 0)) continue;
      const drift = Math.abs(p1 / p0 - 1);
      if (recent > 500 && earlier > 0 && recent >= 2 * earlier && drift < 0.1)
        return { minute: k, ts: b[k].endTs };
    }
    return null;
  },
};

/**
 * NULL — the control.
 *
 * Fires on a launch-id hash, so it carries no information whatsoever. If the
 * harness ever reports this as +EV, the harness is broken and every other
 * result in the run is void. Always run it.
 */
export const NULL_CONTROL = {
  id: "NULL",
  title: "Control: fires pseudo-randomly, carries no information",
  rationale:
    "Falsification check on the harness itself. This must come back INCONCLUSIVE. If it does not, nothing else in the output is trustworthy.",
  eligible: hasTape,
  trigger(tl) {
    let h = 0;
    for (let i = 0; i < tl.launch.length; i++) h = (h * 31 + tl.launch.charCodeAt(i)) >>> 0;
    if (h % 3 !== 0) return null;
    const k = Math.min(2 + (h % 5), tl.bins.length - 1);
    return { minute: k, ts: tl.bins[k].endTs };
  },
};

export const ALL = [H1, H2, H3, H4, H5, H6, H7, NULL_CONTROL];
export const BY_ID = Object.fromEntries(ALL.map((h) => [h.id, h]));
