#!/usr/bin/env node
// @ts-nocheck
/**
 * Tick-level liquidity reconstruction (SPEC IV.2 / M8).
 *
 * Turns the raw `ModifyLiquidity` stream that `tools/liquidity.ts` crawls into
 * the two things the fill simulator was missing:
 *
 *   1. **A point-in-time liquidity map** — which ticks are initialised, and how
 *      much liquidity enters or leaves when price crosses each one. Without it
 *      a fill that leaves the active range has to be refused, because the pool
 *      beyond the current tick is unobserved.
 *   2. **LP withdrawal as an observable** — an LP pulling its range is invisible
 *      in the swap tape. It is the one thing on this chain that can be seen
 *      before the price reacts to it.
 *
 * ## The accounting
 *
 * A position over `[tickLower, tickUpper)` with delta `d` contributes `+d` at
 * `tickLower` and `−d` at `tickUpper`. Active liquidity at tick `T` is then the
 * running sum of those nets over every tick at or below `T`, and crossing a tick
 * upward adds its net while crossing downward subtracts it. That is the whole
 * of Uniswap v3/v4 range accounting.
 */

const Q96 = 2n ** 96n;

/** Uniswap's tick bounds. Nothing outside this range is representable. */
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;

/**
 * √P at a tick, scaled by 2^96.
 *
 * Computed in floating point through a 1e15 intermediate rather than with the
 * on-chain bit-shift algorithm. The relative error is ~1e-15, i.e. far below a
 * millionth of a basis point, and this value is only ever used to decide *where
 * a range ends* — the arithmetic inside a range stays exact BigInt math, which
 * is what the 0 bps validation result depends on.
 */
export function sqrtAtTick(tick) {
  const t = Math.max(MIN_TICK, Math.min(MAX_TICK, tick));
  const ratio = Math.pow(1.0001, t / 2);
  if (!Number.isFinite(ratio) || ratio <= 0) return 0n;
  return (BigInt(Math.round(ratio * 1e15)) * Q96) / 1_000_000_000_000_000n;
}

/** The tick containing a given √P. Inverse of `sqrtAtTick`. */
export function tickAtSqrt(sqrtP) {
  if (sqrtP <= 0n) return MIN_TICK;
  const ratio = Number(sqrtP) / Number(Q96);
  if (!(ratio > 0) || !Number.isFinite(ratio)) return MIN_TICK;
  return Math.floor((2 * Math.log(ratio)) / Math.log(1.0001));
}

/**
 * Build the liquidity map for one pool as of a point in the tape.
 *
 * `events` must be pre-sorted by `(blockNumber, logIndex)`. Only events at or
 * before the cutoff are applied — this is the point-in-time guarantee, and it is
 * the reason the cutoff is a parameter rather than something the caller filters
 * beforehand and forgets to.
 *
 * Returns ticks sorted ascending with their net liquidity, plus the totals that
 * make LP withdrawal measurable.
 */
export function buildTickMap(events, { untilBlock = Infinity, untilLogIndex = Infinity } = {}) {
  const net = new Map();
  let added = 0n;
  let removed = 0n;
  let applied = 0;

  for (const e of events) {
    if (e.blockNumber > untilBlock) break;
    if (e.blockNumber === untilBlock && e.logIndex > untilLogIndex) break;

    const d = e.liquidityDelta;
    if (d === 0n) continue;

    net.set(e.tickLower, (net.get(e.tickLower) || 0n) + d);
    net.set(e.tickUpper, (net.get(e.tickUpper) || 0n) - d);
    if (d > 0n) added += d;
    else removed += -d;
    applied += 1;
  }

  const ticks = [...net.entries()]
    .filter(([, v]) => v !== 0n)
    .sort((a, b) => a[0] - b[0])
    .map(([tick, liquidityNet]) => ({ tick, liquidityNet }));

  return {
    ticks,
    applied,
    liquidityAdded: added,
    liquidityRemoved: removed,
    /**
     * Share of all liquidity ever provided that has since been pulled. The
     * headline rug number: 1.0 means everything that was ever put in is gone.
     */
    withdrawnShare: added > 0n ? Number((removed * 10_000n) / added) / 10_000 : 0,
  };
}

/**
 * Index of the last tick at or below `tick`, or -1.
 *
 * Binary search; the map is sorted once and searched many times per fill.
 */
function floorIndex(ticks, tick) {
  let lo = 0;
  let hi = ticks.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ticks[mid].tick <= tick) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/**
 * Active liquidity implied by the map at a given tick.
 *
 * Used as a cross-check against the `liquidity` field the pool reports on every
 * swap. If the two disagree badly, the map is incomplete — most likely because
 * the crawl has not reached that block yet — and the caller should fall back to
 * the reported value rather than trust a reconstruction.
 */
export function liquidityAtTick(map, tick) {
  let acc = 0n;
  for (const t of map.ticks) {
    if (t.tick > tick) break;
    acc += t.liquidityNet;
  }
  return acc < 0n ? 0n : acc;
}

/**
 * Walk the tick map to find where a swap ends.
 *
 * Returns the sequence of `(sqrtStart, sqrtEnd, liquidity)` segments a trade of
 * unbounded size would traverse, in the given direction, starting from `sqrtP`
 * with `liquidity` active. The caller consumes segments until its input runs
 * out, so this never needs to know the trade size.
 *
 * `zeroForOne` means paying currency0 and receiving currency1, which moves price
 * DOWN — the same convention as the fill simulator and as Uniswap itself.
 */
export function* segments(map, sqrtP, liquidity, zeroForOne, { maxSegments = 256 } = {}) {
  let sqrtCur = sqrtP;
  let L = liquidity;
  let tick = tickAtSqrt(sqrtP);
  let idx = floorIndex(map.ticks, tick);

  for (let n = 0; n < maxSegments; n++) {
    if (L <= 0n) return;

    // Downward: the next boundary is the greatest initialised tick <= current.
    // Upward: the least initialised tick > current.
    const boundary = zeroForOne ? map.ticks[idx] : map.ticks[idx + 1];
    if (!boundary) {
      // No further initialised tick in this direction: the current range runs to
      // the edge of representable price, so this segment is effectively infinite.
      yield { sqrtStart: sqrtCur, sqrtEnd: zeroForOne ? 1n : sqrtAtTick(MAX_TICK), liquidity: L, final: true };
      return;
    }

    const sqrtBoundary = sqrtAtTick(boundary.tick);
    if (zeroForOne ? sqrtBoundary >= sqrtCur : sqrtBoundary <= sqrtCur) {
      // Already at or past this boundary; step over it without emitting an
      // empty segment, which would otherwise spin the loop.
      idx += zeroForOne ? -1 : 1;
      continue;
    }

    yield { sqrtStart: sqrtCur, sqrtEnd: sqrtBoundary, liquidity: L, final: false };

    // Cross it. Going up adds the tick's net; going down removes it.
    L = zeroForOne ? L - boundary.liquidityNet : L + boundary.liquidityNet;
    if (L < 0n) L = 0n;
    sqrtCur = sqrtBoundary;
    idx += zeroForOne ? -1 : 1;
  }
}

/**
 * LP withdrawal activity in a window, for the B5 hypothesis.
 *
 * Point-in-time by construction: it reads only events at or before `untilBlock`.
 * `recentRemovedShare` is the part that matters — liquidity pulled in the last
 * `windowS` seconds as a share of everything still in the pool.
 */
export function withdrawalFeatures(events, { untilBlock = Infinity, untilTs = Infinity, windowS = 900 } = {}) {
  let added = 0n;
  let removed = 0n;
  let recentRemoved = 0n;
  let recentAdded = 0n;
  let lastRemovalTs = null;
  const providers = new Set();

  for (const e of events) {
    if (e.blockNumber > untilBlock) break;
    const d = e.liquidityDelta;
    if (d === 0n) continue;
    const recent = e.timestamp >= untilTs - windowS;

    if (d > 0n) {
      added += d;
      providers.add(e.sender);
      if (recent) recentAdded += d;
    } else {
      removed += -d;
      if (recent) recentRemoved += -d;
      lastRemovalTs = e.timestamp;
    }
  }

  const standing = added - removed;
  return {
    liquidityAdded: added,
    liquidityRemoved: removed,
    standingLiquidity: standing > 0n ? standing : 0n,
    nProviders: providers.size,
    withdrawnShare: added > 0n ? Number((removed * 10_000n) / added) / 10_000 : 0,
    /** Pulled in the window, as a share of what was standing before it. */
    recentRemovedShare:
      standing + recentRemoved > 0n
        ? Number((recentRemoved * 10_000n) / (standing + recentRemoved)) / 10_000
        : 0,
    recentAdded,
    recentRemoved,
    lastRemovalTs,
  };
}

export { Q96 };
