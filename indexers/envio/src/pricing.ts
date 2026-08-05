import { BigDecimal } from "envio";
import {
  ONE_BD,
  Q192,
  Q96,
  SQRT_TICK_BASE,
  ZERO_BD,
} from "./constants.js";

export function exponentToBigDecimal(decimals: number): BigDecimal {
  return new BigDecimal(10).pow(decimals);
}

/**
 * Price of currency1 denominated in currency0, in human units.
 *
 *   (sqrtPriceX96 / 2^96)^2  ->  raw currency1 per raw currency0
 *   ... * 10^dec0 / 10^dec1  ->  human currency1 per human currency0
 *
 * Verified against the live ETH/USDG pool: sqrtPriceX96 3425427624972252341784649
 * with (18, 6) decimals yields 1869.26, matching the explorer's ETH quote.
 */
export function price1Per0(
  sqrtPriceX96: bigint,
  dec0: number,
  dec1: number
): BigDecimal {
  if (sqrtPriceX96 === 0n) return ZERO_BD;
  const num = new BigDecimal((sqrtPriceX96 * sqrtPriceX96).toString());
  const ratio = num.div(Q192);
  return ratio.times(exponentToBigDecimal(dec0)).div(exponentToBigDecimal(dec1));
}

/** Price of currency0 denominated in currency1. */
export function price0Per1(
  sqrtPriceX96: bigint,
  dec0: number,
  dec1: number
): BigDecimal {
  const p = price1Per0(sqrtPriceX96, dec0, dec1);
  if (p.isZero()) return ZERO_BD;
  return ONE_BD.div(p);
}

// ---------------------------------------------------------------------------
// Tick math — used to turn a ModifyLiquidity `liquidityDelta` into the actual
// token amounts deposited, which events alone do not carry in Uniswap v4.
// ---------------------------------------------------------------------------

/**
 * Significant decimals kept between squarings.
 *
 * This cap is load-bearing, not cosmetic. `DECIMAL_PLACES` in bignumber.js only
 * governs division and sqrt — **multiplication is exact and unbounded**. Each
 * `b.times(b)` therefore doubles the digit count, and exponentiating by
 * squaring over a tick range near ±200,000 needs ~18 squarings:
 *
 *     squaring  4:        578 digits
 *     squaring  8:      9,218 digits
 *     squaring 12:    147,458 digits
 *     squaring 14:    589,826 digits
 *     squaring 18:  ~150,000,000 digits
 *
 * Uncapped, a single wide-range ModifyLiquidity pins a core at 100% and the
 * indexer stalls forever with no error and no log line. The Goldsky subgraph
 * does not have this bug: graph-node's BigDecimal truncates to 34 significant
 * digits on every operation, so the same algorithm stays bounded there.
 */
const POW_PRECISION = 60;

/** base^exp for integer exponents, by squaring. ~20 multiplications at tick range. */
export function bdPow(base: BigDecimal, exp: number): BigDecimal {
  const negative = exp < 0;
  let e = negative ? -exp : exp;
  let result = ONE_BD;
  let b = base;
  while (e > 0) {
    if ((e & 1) === 1) result = result.times(b).decimalPlaces(POW_PRECISION);
    e = e >> 1;
    if (e > 0) b = b.times(b).decimalPlaces(POW_PRECISION);
  }
  return negative ? ONE_BD.div(result) : result;
}

/** sqrt(1.0001)^tick == 1.0001^(tick/2) == sqrtRatioAtTick, as a BigDecimal. */
export function sqrtRatioAtTick(tick: number): BigDecimal {
  return bdPow(SQRT_TICK_BASE, tick);
}

export type Amounts = { amount0: BigDecimal; amount1: BigDecimal };

/**
 * Raw (undecimalized) token amounts represented by `liquidity` over
 * [tickLower, tickUpper] at the given current sqrt price.
 *
 * Validated against the live launch of UNICORN (0xf188...2877): liquidity
 * 50049157697948256025510 over [-208980, 198060] at the initialization price
 * returns amount0 = 0 and amount1 = 1.0e27 — exactly the 1e9 token supply the
 * transaction moved into the PoolManager, and zero ETH.
 */
export function amountsForLiquidity(
  sqrtPriceX96: bigint,
  tickLower: number,
  tickUpper: number,
  liquidity: bigint
): Amounts {
  const L = new BigDecimal(liquidity.toString());
  if (L.isZero()) return { amount0: ZERO_BD, amount1: ZERO_BD };

  const sp = new BigDecimal(sqrtPriceX96.toString()).div(Q96);
  let sa = sqrtRatioAtTick(tickLower);
  let sb = sqrtRatioAtTick(tickUpper);
  if (sa.gt(sb)) [sa, sb] = [sb, sa];
  if (sa.isZero() || sb.isZero()) {
    return { amount0: ZERO_BD, amount1: ZERO_BD };
  }

  if (sp.lte(sa)) {
    // Entirely below the range: all currency0.
    return { amount0: L.times(sb.minus(sa)).div(sa.times(sb)), amount1: ZERO_BD };
  }
  if (sp.lt(sb)) {
    // In range: both sides.
    return {
      amount0: L.times(sb.minus(sp)).div(sp.times(sb)),
      amount1: L.times(sp.minus(sa)),
    };
  }
  // Entirely above the range: all currency1. This is the single-sided shape
  // every instant launch uses — the pool opens with tokens and no ETH floor.
  return { amount0: ZERO_BD, amount1: L.times(sb.minus(sa)) };
}

/** raw integer amount -> human decimal amount */
export function toDecimal(raw: bigint, decimals: number): BigDecimal {
  if (raw === 0n) return ZERO_BD;
  return new BigDecimal(raw.toString()).div(exponentToBigDecimal(decimals));
}

export function absBigInt(v: bigint): bigint {
  return v < 0n ? -v : v;
}
