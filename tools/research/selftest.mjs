#!/usr/bin/env node
/**
 * Self-test for the research harness.
 *
 * A backtester is a machine for producing confident numbers. That makes a
 * broken one worse than none at all, because it is persuasive. So before the
 * harness is pointed at real data it is pointed at fixtures where the answer is
 * known, and it has to get them right.
 *
 * Four checks:
 *
 *   1. Planted edge is found.        A signal that genuinely precedes a move
 *                                    must come back +EV.
 *   2. Null control stays null.      An information-free signal must not.
 *   3. Fills are causal.             You cannot be filled at or before the
 *                                    price that triggered you.
 *   4. Smart-money is chronological. A wallet's profitability at time T must
 *                                    ignore everything it did after T.
 *
 * Runs with no database.
 */

import { annotateSmartMoney, buildBins, buildBidBins, SMART_PNL_USD } from "./features.mjs";
import { prepare, timeSplit, runHypothesis, simulateTrade } from "./engine.mjs";
import { NULL_CONTROL } from "./hypotheses.mjs";

// --- deterministic RNG -----------------------------------------------------

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 1_000_000) / 1_000_000;
  };
}

/**
 * Build a synthetic launch.
 *
 * `winner` launches get a real buyer-acceleration burst at minute 5 followed by
 * a price expansion; losers get flat noise. That is the planted structure check
 * 1 has to recover.
 */
function makeLaunch(id, { winner, t0, rand }) {
  const swaps = [];
  let price = 0.001;
  const push = (ts, isBuy, origin, usd) => {
    swaps.push({ ts, block: ts, origin, isBuy, usd, tokens: usd / price, price });
  };

  for (let minute = 0; minute < 90; minute++) {
    const ts = t0 + minute * 60;
    const burst = winner && minute >= 5 && minute <= 8;
    const nTrades = burst ? 14 : 2 + Math.floor(rand() * 3);

    for (let i = 0; i < nTrades; i++) {
      const isBuy = burst ? rand() < 0.85 : rand() < 0.5;
      const origin = `0xw${Math.floor(rand() * (burst ? 400 : 40))}`;
      push(ts + i * 3, isBuy, origin, 40 + rand() * 120);
      // Winners expand after the burst; losers drift on noise alone.
      if (winner && minute > 8) price *= 1 + 0.004 * (rand() < 0.62 ? 1 : -1);
      else price *= 1 + 0.002 * (rand() < 0.5 ? 1 : -1);
    }
  }

  return {
    launch: id,
    symbol: winner ? "WIN" : "LOSE",
    path: "INSTANT",
    status: "LIVE",
    creator: `0xc${id}`,
    createdAt: t0 - 60,
    tradeableAt: t0,
    firstSwapAt: t0,
    blocksToFirstSwap: 10,
    poolFee: 10_000,
    hasAuction: false,
    swaps,
    bids: [],
  };
}

/** A cohort with a planted edge: 40% winners, spread across a year of launch times. */
export function syntheticTimelines({ n = 300, winnerRate = 0.4, seed = 7 } = {}) {
  const rand = rng(seed);
  const timelines = new Map();
  const base = 1_700_000_000;
  for (let i = 0; i < n; i++) {
    const winner = rand() < winnerRate;
    const t0 = base + i * 86_400;
    const id = `0xlaunch${String(i).padStart(4, "0")}`;
    timelines.set(id, makeLaunch(id, { winner, t0, rand }));
  }
  return timelines;
}

// --- the checks ------------------------------------------------------------

/** The planted signal: exactly the burst makeLaunch() inserts at minute 5. */
const PLANTED = {
  id: "PLANTED",
  title: "Planted edge (fixture only)",
  rationale: "Buyer burst that genuinely precedes expansion in the fixtures.",
  eligible: (tl) => Array.isArray(tl.bins) && tl.bins.length >= 3,
  trigger(tl) {
    const b = tl.bins;
    for (let k = 1; k < Math.min(b.length, 30); k++) {
      if (b[k].uniqueBuyers >= 8 && b[k].uniqueBuyers >= 2 * b[k - 1].uniqueBuyers)
        return { minute: k, ts: b[k].endTs };
    }
    return null;
  },
};

function checkPlantedEdgeFound(split) {
  const r = runHypothesis(PLANTED, split);
  const h6 = r.results.find((x) => x.horizon === "6h");
  const ok = h6.train.signal.mean > h6.train.base.mean && h6.train.signal.n >= 20;
  return {
    name: "planted edge is recovered",
    ok,
    detail: `signal ${(h6.train.signal.mean * 100).toFixed(1)}% vs base ${(h6.train.base.mean * 100).toFixed(1)}% on n=${h6.train.signal.n}`,
  };
}

function checkNullStaysNull(split) {
  const r = runHypothesis(NULL_CONTROL, split);
  const bad = r.results.filter((x) => x.holdout.verdict === "+EV");
  return {
    name: "null control does not report +EV",
    ok: bad.length === 0,
    detail: bad.length ? `reported +EV at ${bad.map((b) => b.horizon).join(", ")}` : "inconclusive at every horizon",
  };
}

/**
 * Causality. Fill must come from a swap strictly after the trigger timestamp.
 * If this ever passes with `>=`, every backtest above it is fiction.
 */
function checkFillIsCausal() {
  const t0 = 1_700_000_000;
  const tl = {
    launch: "0xcausal",
    firstSwapAt: t0,
    poolFee: 10_000,
    swaps: [
      { ts: t0 + 0, block: 1, origin: "0xa", isBuy: true, usd: 100, tokens: 1000, price: 0.1 },
      { ts: t0 + 60, block: 2, origin: "0xb", isBuy: true, usd: 100, tokens: 1000, price: 0.2 },
      { ts: t0 + 120, block: 3, origin: "0xc", isBuy: true, usd: 100, tokens: 1000, price: 0.4 },
    ],
  };
  // Trigger exactly on the second swap's timestamp: the fill must be the third.
  const trade = simulateTrade(tl, t0 + 60, 3600, {
    slippageBps: 0,
    feeBps: 0,
    gasUsd: 0,
    positionUsd: 100,
  });
  const ok = trade.filled && trade.entryTs === t0 + 120;
  return {
    name: "fill is strictly after the trigger",
    ok,
    detail: ok ? "filled on the next print, not the triggering one" : `filled at ${trade.entryTs - t0}s (expected 120s)`,
  };
}

/**
 * Chronology. A wallet that makes all its money late must NOT be labelled
 * profitable early. This is the check that catches a `wallet_pnl` join
 * sneaking back in.
 */
function checkSmartMoneyIsChronological() {
  const t0 = 1_700_000_000;
  const timelines = new Map();
  timelines.set("0xtokА", {
    launch: "0xtokA",
    firstSwapAt: t0,
    poolFee: 10_000,
    createdAt: t0,
    swaps: [
      // The wallet buys cheap, then sells much later for a large profit.
      { ts: t0, block: 1, origin: "0xlate", isBuy: true, usd: 100, tokens: 1_000_000, price: 0.0001 },
      { ts: t0 + 10_000, block: 2, origin: "0xlate", isBuy: false, usd: 50_000, tokens: 1_000_000, price: 0.05 },
    ],
    bids: [],
  });
  timelines.set("0xtokB", {
    launch: "0xtokB",
    // A later launch the same wallet buys into, AFTER it became profitable.
    firstSwapAt: t0 + 20_000,
    poolFee: 10_000,
    createdAt: t0 + 20_000,
    swaps: [
      { ts: t0 + 20_000, block: 3, origin: "0xlate", isBuy: true, usd: 100, tokens: 1000, price: 0.1 },
    ],
    bids: [],
  });

  annotateSmartMoney(timelines);

  const early = timelines.get("0xtokА").swaps[0].priorRealizedPnl;
  const later = timelines.get("0xtokB").swaps[0].priorRealizedPnl;
  const ok = early === 0 && later >= SMART_PNL_USD;
  return {
    name: "smart-money label is point-in-time",
    ok,
    detail: `prior PnL was $${early.toFixed(0)} at the first buy and $${later.toFixed(0)} at the later one`,
  };
}

// --- runner ----------------------------------------------------------------

export async function runSelftest() {
  console.log("\nResearch harness self-test (no database required)\n" + "─".repeat(60));

  const timelines = syntheticTimelines();
  annotateSmartMoney(timelines);
  prepare(timelines);
  const split = timeSplit(timelines);

  const checks = [
    checkPlantedEdgeFound(split),
    checkNullStaysNull(split),
    checkFillIsCausal(),
    checkSmartMoneyIsChronological(),
  ];

  let failed = 0;
  for (const c of checks) {
    if (!c.ok) failed += 1;
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}\n      ${c.detail}`);
  }

  console.log("─".repeat(60));
  console.log(
    failed === 0
      ? "All checks passed. The harness recovers a real edge, rejects a fake one,\n" +
          "fills causally, and labels wallets without reading the future.\n"
      : `${failed} check(s) failed — do not trust any output from this harness yet.\n`,
  );
  return failed === 0;
}

export { buildBins, buildBidBins };
