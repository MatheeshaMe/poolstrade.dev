import { BigDecimal, BigInt, Bytes } from "@graphprotocol/graph-ts";
import {
  ETH_USD_MAX,
  ETH_USD_MIN,
  ETH_USD_REF_STABLE_DECIMALS,
  ONE_BD,
  Q192,
  Q96,
  SQRT_TICK_BASE,
  ZERO_BD,
} from "./constants";
import { exponentToBigDecimal, getGlobal } from "./utils";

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
  sqrtPriceX96: BigInt,
  dec0: i32,
  dec1: i32
): BigDecimal {
  if (sqrtPriceX96.equals(BigInt.fromI32(0))) return ZERO_BD;
  let num = sqrtPriceX96.times(sqrtPriceX96).toBigDecimal();
  let ratio = num.div(Q192);
  return ratio.times(exponentToBigDecimal(dec0)).div(exponentToBigDecimal(dec1));
}

/** Price of currency0 denominated in currency1. */
export function price0Per1(
  sqrtPriceX96: BigInt,
  dec0: i32,
  dec1: i32
): BigDecimal {
  let p = price1Per0(sqrtPriceX96, dec0, dec1);
  if (p.equals(ZERO_BD)) return ZERO_BD;
  return ONE_BD.div(p);
}

/**
 * Refresh the ETH/USD feed from one of the pinned native-ETH/USDG pools.
 *
 * Guarded twice:
 *  - the candidate must sit inside a plausible band, so one manipulated tick
 *    cannot reprice every launch in the subgraph;
 *  - a shallower reference pool cannot displace a deeper one, so draining the
 *    thin pool does not capture the feed.
 */
export function updateEthPriceFromRefPool(
  poolIdHex: string,
  sqrtPriceX96: BigInt,
  liquidity: BigInt,
  blockNumber: BigInt
): void {
  // Reference pools are native ETH (18dp, currency0) / USDG (6dp, currency1).
  let candidate = price1Per0(sqrtPriceX96, 18, ETH_USD_REF_STABLE_DECIMALS);
  if (candidate.le(ETH_USD_MIN) || candidate.ge(ETH_USD_MAX)) return;

  let g = getGlobal();
  let incumbent = g.ethPriceRefPool;
  let samePool = incumbent !== null && incumbent!.toHexString() == poolIdHex;

  if (!samePool && liquidity.lt(g.ethPriceRefLiquidity)) return;

  g.ethPriceUSD = candidate;
  g.ethPriceRefLiquidity = liquidity;
  g.ethPriceRefPool = Bytes.fromHexString(poolIdHex) as Bytes;
  g.ethPriceUpdatedAtBlock = blockNumber;
  g.save();
}

// ---------------------------------------------------------------------------
// Tick math — used to turn a ModifyLiquidity `liquidityDelta` into the actual
// token amounts deposited, which events alone do not carry in Uniswap v4.
// ---------------------------------------------------------------------------

/** base^exp for i32 exponents, by squaring. ~20 multiplications at tick range. */
export function bdPow(base: BigDecimal, exp: i32): BigDecimal {
  let negative = exp < 0;
  let e = negative ? -exp : exp;
  let result = ONE_BD;
  let b = base;
  while (e > 0) {
    if ((e & 1) == 1) result = result.times(b);
    e = e >> 1;
    if (e > 0) b = b.times(b);
  }
  if (negative) return ONE_BD.div(result);
  return result;
}

/** sqrt(1.0001)^tick == 1.0001^(tick/2) == sqrtRatioAtTick, as a BigDecimal. */
export function sqrtRatioAtTick(tick: i32): BigDecimal {
  return bdPow(SQRT_TICK_BASE, tick);
}

export class Amounts {
  amount0: BigDecimal;
  amount1: BigDecimal;
  constructor(a0: BigDecimal, a1: BigDecimal) {
    this.amount0 = a0;
    this.amount1 = a1;
  }
}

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
  sqrtPriceX96: BigInt,
  tickLower: i32,
  tickUpper: i32,
  liquidity: BigInt
): Amounts {
  let L = liquidity.toBigDecimal();
  if (L.equals(ZERO_BD)) return new Amounts(ZERO_BD, ZERO_BD);

  let sp = sqrtPriceX96.toBigDecimal().div(Q96);
  let sa = sqrtRatioAtTick(tickLower);
  let sb = sqrtRatioAtTick(tickUpper);
  if (sa.gt(sb)) {
    let tmp = sa;
    sa = sb;
    sb = tmp;
  }
  if (sa.equals(ZERO_BD) || sb.equals(ZERO_BD)) {
    return new Amounts(ZERO_BD, ZERO_BD);
  }

  if (sp.le(sa)) {
    // Entirely below the range: all currency0.
    let a0 = L.times(sb.minus(sa)).div(sa.times(sb));
    return new Amounts(a0, ZERO_BD);
  }
  if (sp.lt(sb)) {
    // In range: both sides.
    let a0 = L.times(sb.minus(sp)).div(sp.times(sb));
    let a1 = L.times(sp.minus(sa));
    return new Amounts(a0, a1);
  }
  // Entirely above the range: all currency1. This is the single-sided shape
  // every instant launch uses — the pool opens with tokens and no ETH floor.
  let a1 = L.times(sb.minus(sa));
  return new Amounts(ZERO_BD, a1);
}
