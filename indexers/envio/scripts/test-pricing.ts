/**
 * Pricing regression tests.
 *
 * These assert against values independently verified on-chain and already
 * reproduced by the Goldsky subgraph, so they pin the two implementations to
 * the same arithmetic rather than merely to each other.
 *
 * Run: npm test   (from indexers/envio)
 */

import { BigDecimal } from "envio";
import { amountsForLiquidity, bdPow, price1Per0, sqrtRatioAtTick } from "../src/pricing.js";
import { SQRT_TICK_BASE } from "../src/constants.js";

let failures = 0;
function check(name: string, actual: string, expected: string) {
  if (actual === expected) {
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}\n          expected ${expected}\n          actual   ${actual}`);
  }
}
function checkClose(name: string, actual: BigDecimal, expected: string, tolerance: string) {
  const diff = actual.minus(new BigDecimal(expected)).abs();
  if (diff.lte(new BigDecimal(tolerance))) {
    console.log(`  ok    ${name} (${actual.toFixed(6)})`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}\n          expected ~${expected}\n          actual    ${actual.toFixed(12)}`);
  }
}

console.log("\nETH/USD reference pool");
// Verified against the explorer's independently sourced ETH quote of $1869.87.
checkClose(
  "price1Per0(3425427624972252341784649, 18, 6) == 1869.26",
  price1Per0(3425427624972252341784649n, 18, 6),
  "1869.26",
  "0.01"
);

console.log("\nTick math is bounded");
// The regression this file exists for: unbounded BigDecimal squaring made this
// take longer than the heat death of a batch. It must be instant.
{
  const t0 = Date.now();
  const r = sqrtRatioAtTick(198060);
  const ms = Date.now() - t0;
  const digits = r.toFixed().length;
  if (ms < 250 && digits < 200) {
    console.log(`  ok    sqrtRatioAtTick(198060) in ${ms}ms, ${digits} digits`);
  } else {
    failures++;
    console.log(`  FAIL  sqrtRatioAtTick(198060) took ${ms}ms and produced ${digits} digits`);
  }
}
{
  const t0 = Date.now();
  sqrtRatioAtTick(-887272); // v3/v4 MIN_TICK — the widest input possible
  const ms = Date.now() - t0;
  if (ms < 250) console.log(`  ok    sqrtRatioAtTick(MIN_TICK) in ${ms}ms`);
  else {
    failures++;
    console.log(`  FAIL  sqrtRatioAtTick(MIN_TICK) took ${ms}ms`);
  }
}

console.log("\nTick math is still correct");
// 1.0001^(tick/2): sqrt(1.0001)^2 must return the base exactly.
checkClose("bdPow(sqrt(1.0001), 2) == 1.0001", bdPow(SQRT_TICK_BASE, 2), "1.0001", "1e-30");
// Uniswap's own identity: sqrtRatioAtTick(0) == 1
check("sqrtRatioAtTick(0) == 1", sqrtRatioAtTick(0).toFixed(), "1");
// The defining identity: sqrtRatioAtTick(t)^2 == 1.0001^t. Self-checking, so a
// precision cap that was too aggressive would show up here rather than needing
// a hand-computed constant.
{
  const t = 276324;
  const lhs = sqrtRatioAtTick(t).pow(2);
  const rhs = bdPow(new BigDecimal("1.0001"), t);
  const relErr = lhs.minus(rhs).abs().div(rhs);
  if (relErr.lt(new BigDecimal("1e-12"))) {
    console.log(`  ok    sqrtRatioAtTick(t)^2 == 1.0001^t  (rel err ${relErr.toExponential(2)})`);
  } else {
    failures++;
    console.log(`  FAIL  sqrtRatioAtTick(t)^2 != 1.0001^t  (rel err ${relErr.toExponential(2)})`);
  }
}

console.log("\nUNICORN launch — initial liquidity reconstruction");
// The exact figures from the live launch of 0xf188…2877. The transaction moved
// 1e27 raw units (1e9 tokens at 18dp) into the PoolManager and zero ETH.
{
  const a = amountsForLiquidity(
    1583006913070903104376321276546258n,
    -208980,
    198060,
    50049157697948256025510n
  );
  check("amount0 == 0 (single-sided: no ETH floor at t=0)", a.amount0.toFixed(), "0");
  checkClose(
    "amount1 == 1e27 raw (== 1,000,000,000 tokens)",
    a.amount1.div(new BigDecimal(10).pow(18)),
    "1000000000",
    "0.01"
  );
}

console.log(`\n${failures === 0 ? "PASS" : `FAIL — ${failures} assertion(s)`}`);
process.exit(failures === 0 ? 0 : 1);
