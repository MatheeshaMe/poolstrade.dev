#!/usr/bin/env node
// @ts-nocheck
/**
 * Point-in-time feature construction.
 *
 * Every value produced here is computed from data that existed at or before
 * the timestamp it is attached to. That constraint is the whole point of the
 * file, and it is easy to violate by accident, so the two places it matters
 * are called out inline.
 */

/** A wallet counts as "already profitable" above this realized PnL, in USD. */
export const SMART_PNL_USD = Number(process.env.RESEARCH_SMART_PNL_USD || 1000);

/** Bin width. One minute is the finest resolution that still has bodies in it. */
export const BIN_SECONDS = Number(process.env.RESEARCH_BIN_SECONDS || 60);

/**
 * Smallest pre-trade transfer that counts as an allocation, as a share of
 * supply. One part in a million; below this it is a probe or a rounding
 * remainder, not somebody being handed inventory.
 */
export const PRETRADE_DUST_SHARE = Number(process.env.RESEARCH_PRETRADE_DUST || 1e-6);

/**
 * Annotate every swap with the swapper's realized PnL *as of immediately
 * before that swap*.
 *
 * THIS IS THE LOOK-AHEAD TRAP THE HARNESS EXISTS TO AVOID.
 *
 * The obvious implementation is to join `wallet_pnl` and call any wallet above
 * some threshold "smart". That view is computed over all history, including
 * trades that had not happened yet at the moment you are pretending to decide.
 * A wallet is labelled smart *because* of the very move you are trying to
 * predict, so any strategy conditioned on it backtests beautifully and cannot
 * be traded.
 *
 * So realized PnL is rebuilt here incrementally, in global chronological order
 * across every launch at once, with weighted-average cost basis per
 * (wallet, token) — the same accounting as tools/sql/analytics.sql, just
 * played forward instead of aggregated at the end.
 */
export function annotateSmartMoney(timelines) {
  const all = [];
  for (const tl of timelines.values()) {
    for (const s of tl.swaps) all.push({ s, token: tl.launch });
  }
  // Global time order. Ties broken by block so same-second swaps stay stable.
  all.sort((a, b) => a.s.ts - b.s.ts || a.s.block - b.s.block);

  /** wallet -> cumulative realized PnL in USD, from settled sells only. */
  const realized = new Map();
  /** `${wallet}|${token}` -> { tokensBought, usdSpent, tokensSold }. */
  const basis = new Map();

  for (const { s, token } of all) {
    const w = s.origin;

    // Read BEFORE applying this swap. This is the value a decision made at
    // this instant could legitimately have seen.
    s.priorRealizedPnl = realized.get(w) || 0;

    const key = `${w}|${token}`;
    let b = basis.get(key);
    if (!b) {
      b = { tokensBought: 0, usdSpent: 0, tokensSold: 0 };
      basis.set(key, b);
    }

    if (s.isBuy) {
      b.tokensBought += s.tokens;
      b.usdSpent += s.usd;
    } else {
      const avgCost = b.tokensBought > 0 ? b.usdSpent / b.tokensBought : 0;
      // Clamp sold units to units bought: tokens that arrived by airdrop,
      // auction settlement or transfer have no observed basis here, exactly as
      // documented for wallet_token_pnl. Booking them at zero cost would hand
      // those wallets free profit and promote them into "smart" early.
      const settled = Math.min(s.tokens, Math.max(b.tokensBought - b.tokensSold, 0));
      const proceeds = s.tokens > 0 ? s.usd * (settled / s.tokens) : 0;
      realized.set(w, (realized.get(w) || 0) + (proceeds - avgCost * settled));
      b.tokensSold += s.tokens;
    }
  }

  return timelines;
}

/**
 * Bucket a launch's tape into fixed-width bins from its first swap.
 *
 * Bin `k` covers [t0 + k*BIN, t0 + (k+1)*BIN). Cumulative fields are inclusive
 * of bin k, so a signal reading bins[0..k] is reading the world as it looked
 * at the close of bin k and no later.
 */
export function buildBins(tl, { binSeconds = BIN_SECONDS, maxBins = 360 } = {}) {
  if (!tl.firstSwapAt || tl.swaps.length === 0) return [];
  const t0 = tl.firstSwapAt;

  const bins = [];
  const seenBuyers = new Set();
  const buyerCounts = new Map();
  let cumVolume = 0;

  for (const s of tl.swaps) {
    const k = Math.floor((s.ts - t0) / binSeconds);
    if (k < 0) continue;
    if (k >= maxBins) break;

    while (bins.length <= k) {
      const i = bins.length;
      bins.push({
        minute: i,
        endTs: t0 + (i + 1) * binSeconds,
        buys: 0,
        sells: 0,
        buyUsd: 0,
        sellUsd: 0,
        volumeUsd: 0,
        binBuyers: new Set(),
        newBuyers: 0,
        repeatBuyers: 0,
        smartBuyers: 0,
        lastPrice: bins.length > 0 ? bins[bins.length - 1].lastPrice : 0,
        cumUniqueBuyers: seenBuyers.size,
        cumVolumeUsd: cumVolume,
      });
    }

    const bin = bins[k];
    bin.volumeUsd += s.usd;
    bin.lastPrice = s.price;

    if (s.isBuy) {
      bin.buys += 1;
      bin.buyUsd += s.usd;
      if (!bin.binBuyers.has(s.origin)) {
        bin.binBuyers.add(s.origin);
        if (seenBuyers.has(s.origin)) bin.repeatBuyers += 1;
        else bin.newBuyers += 1;
        // Point-in-time: priorRealizedPnl was frozen before this swap ran.
        if ((s.priorRealizedPnl || 0) >= SMART_PNL_USD) bin.smartBuyers += 1;
      }
      seenBuyers.add(s.origin);
    } else {
      bin.sells += 1;
      bin.sellUsd += s.usd;
    }

    cumVolume += s.usd;
    bin.cumUniqueBuyers = seenBuyers.size;
    bin.cumVolumeUsd = cumVolume;
  }

  // Carry cumulative state across empty bins so a gap does not read as a reset.
  for (let i = 1; i < bins.length; i++) {
    if (bins[i].cumUniqueBuyers < bins[i - 1].cumUniqueBuyers)
      bins[i].cumUniqueBuyers = bins[i - 1].cumUniqueBuyers;
    if (bins[i].cumVolumeUsd < bins[i - 1].cumVolumeUsd)
      bins[i].cumVolumeUsd = bins[i - 1].cumVolumeUsd;
    if (bins[i].lastPrice === 0) bins[i].lastPrice = bins[i - 1].lastPrice;
  }

  for (const b of bins) {
    b.uniqueBuyers = b.binBuyers.size;
    delete b.binBuyers;
  }
  return bins;
}

/**
 * Bucket auction bids into bins from the first bid.
 *
 * This is the only phase where demand is observable before a price exists, so
 * it gets its own timeline rather than being folded into the swap bins.
 */
export function buildBidBins(tl, { binSeconds = BIN_SECONDS, maxBins = 720 } = {}) {
  if (!tl.bids.length) return [];
  const t0 = tl.bids[0].ts;

  const bins = [];
  const seenBidders = new Set();
  let netUsd = 0;

  for (const b of tl.bids) {
    const k = Math.floor((b.ts - t0) / binSeconds);
    if (k < 0 || k >= maxBins) continue;

    while (bins.length <= k) {
      const i = bins.length;
      bins.push({
        minute: i,
        endTs: t0 + (i + 1) * binSeconds,
        submits: 0,
        exits: 0,
        netUsdDelta: 0,
        cumNetUsd: netUsd,
        cumUniqueBidders: seenBidders.size,
      });
    }

    const bin = bins[k];
    if (b.kind === "SUBMITTED") {
      bin.submits += 1;
      seenBidders.add(b.bidder);
    } else if (b.kind === "EXITED") {
      bin.exits += 1;
    }
    // quoteDelta is signed: + on submit, - on exit, 0 on claim.
    const signedUsd = b.quoteDelta >= 0 ? b.usd : -Math.abs(b.usd);
    bin.netUsdDelta += signedUsd;
    netUsd += signedUsd;
    bin.cumNetUsd = netUsd;
    bin.cumUniqueBidders = seenBidders.size;
  }

  for (let i = 1; i < bins.length; i++) {
    if (bins[i].cumNetUsd === 0 && bins[i].submits === 0 && bins[i].exits === 0)
      bins[i].cumNetUsd = bins[i - 1].cumNetUsd;
    if (bins[i].cumUniqueBidders < bins[i - 1].cumUniqueBidders)
      bins[i].cumUniqueBidders = bins[i - 1].cumUniqueBidders;
  }
  return bins;
}

/** Sum a numeric field over bins [from, to). Missing bins contribute zero. */
export function sumRange(bins, field, from, to) {
  let acc = 0;
  for (let i = Math.max(0, from); i < Math.min(bins.length, to); i++) acc += bins[i][field] || 0;
  return acc;
}

/**
 * Pre-trade allocation concentration (SPEC A3).
 *
 * Who was handed supply *before a price existed*. This is the most genuinely
 * pre-price feature available on this chain: it is fixed before the first swap,
 * so it cannot be a restatement of who bought early, and unlike every
 * participation feature it is not a disguised copy of price momentum.
 *
 * The claim it exists to test is mechanical rather than behavioural — a wallet
 * holding 30% of supply at zero cost basis is the marginal seller, and the
 * price has to absorb them before it can do anything else.
 */
export function preTradeConcentration(tl) {
  const byRecipient = new Map();
  let creatorRetained = 0;

  for (const t of tl.preTrade) {
    const share = t.supplyShare || 0;
    // Dust is not an allocation. Most pre-trade transfers on this chain are a
    // few hundred wei — probe transactions and rounding — and counting them
    // makes the median launch look "diffusely allocated" when in fact nothing
    // was allocated at all. Without this floor the tercile cut lands at 2e-25
    // and the hypothesis selects noise.
    if (!(share >= PRETRADE_DUST_SHARE)) continue;
    byRecipient.set(t.recipient, (byRecipient.get(t.recipient) || 0) + share);
    if (t.fromCreator) creatorRetained += share;
  }

  const shares = [...byRecipient.values()].sort((a, b) => b - a);
  const topN = (n) => shares.slice(0, n).reduce((a, b) => a + b, 0);

  return {
    nRecipients: shares.length,
    top1: shares[0] || 0,
    top5: topN(5),
    top10: topN(10),
    total: topN(shares.length),
    creatorRetained,
    /**
     * Herfindahl over the pre-trade allocation. Distinguishes "one whale" from
     * "fifty wallets with 2% each", which top-5 alone cannot.
     */
    hhi: shares.reduce((a, s) => a + s * s, 0),
  };
}

/**
 * Cheapest same-token venue that existed at time `ts`.
 *
 * Point-in-time by construction: a pool created after `ts` is not a venue you
 * could have used. Fee tiers on this chain span 1 pip to 320,000 pips, so which
 * door you walk through is worth more than most signals (SPEC II.2).
 */
export function cheapestVenueAt(tl, ts, canonicalFeePips) {
  let best = canonicalFeePips;
  let bestPool = null;
  for (const p of tl.altPools) {
    if (p.createdAt > ts) continue;
    // A venue with almost no flow is a quote, not a market; requiring some
    // history keeps this from "discovering" free execution in a dead pool.
    if (p.swaps < 50) continue;
    if (p.feePips > 0 && p.feePips < best) {
      best = p.feePips;
      bestPool = p.pool;
    }
  }
  return { feePips: best, pool: bestPool };
}
