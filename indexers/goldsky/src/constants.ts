import { Address, BigDecimal, BigInt, Bytes } from "@graphprotocol/graph-ts";

export const ZERO_BI = BigInt.fromI32(0);
export const ONE_BI = BigInt.fromI32(1);
export const ZERO_BD = BigDecimal.fromString("0");
export const ONE_BD = BigDecimal.fromString("1");

export const ADDRESS_ZERO = "0x0000000000000000000000000000000000000000";

/** Verified on-chain, Robinhood Chain (4663). */
export const LIQUIDITY_LAUNCHER = "0x00004c4ccc709ef590f7c81102c0689f0263d4e9";
export const POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
export const POSITION_MANAGER = "0x58daec3116aae6d93017baaea7749052e8a04fa7";

/**
 * Quote currencies we can price a launch against.
 * Native ETH is address(0) and, because it sorts below every real address, it
 * is ALWAYS currency0 when present in a v4 PoolKey.
 */
export const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
export const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168"; // Global Dollar, 6 dp
export const USDE = "0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34"; // Ethena USDe, 18 dp

/**
 * ETH/USD oracle.
 *
 * Deliberately hard-pinned to poolIds rather than resolved by symbol: this
 * chain carries dozens of vanity-address impostors literally named "USDC"
 * ("United States Dump Coin", "United States Debt Coin", ...). Any symbol- or
 * name-based lookup would eventually price the whole subgraph off a scam pool.
 *
 * Both are native-ETH/USDG v4 pools. Whichever reports the deeper in-range
 * liquidity at the time of a swap wins, so a drained pool cannot capture the
 * price feed.
 */
export const ETH_USD_REF_POOLS: string[] = [
  "0x24107d152f14a76d292123265ae3f3c71f863fc2f4ef7ba49d64e78d28ea379e", // fee 100
  "0x387bf619da4d3fb62bb276482693dba1b9b3520f573cabdfe033384a24125982", // fee 500
];
/** Decimals of the stable side of the reference pools (USDG). */
export const ETH_USD_REF_STABLE_DECIMALS = 6;

/**
 * Sanity band for the ETH/USD feed. A swap that would move the oracle outside
 * this range is ignored rather than written — a single manipulated tick must
 * never be able to reprice every launch in the subgraph.
 */
export const ETH_USD_MIN = BigDecimal.fromString("50");
export const ETH_USD_MAX = BigDecimal.fromString("100000");

/** sqrt(1.0001), to well beyond the precision graph-node's BigDecimal keeps. */
export const SQRT_TICK_BASE = BigDecimal.fromString(
  "1.000049998750062496094023416993798697"
);

export const Q192 = BigDecimal.fromString(
  "6277101735386680763835789423207666416102355444464034512896"
);
export const Q96 = BigDecimal.fromString("79228162514264337593543950336");

export function isRefPool(poolId: string): boolean {
  for (let i = 0; i < ETH_USD_REF_POOLS.length; i++) {
    if (ETH_USD_REF_POOLS[i] == poolId) return true;
  }
  return false;
}

/** Currencies whose value is denominated in ETH (native or wrapped). */
export function isEthQuote(currency: string): boolean {
  return currency == ADDRESS_ZERO || currency == WETH;
}

/** Currencies pegged ~1:1 to USD that we trust for pricing. */
export function isUsdQuote(currency: string): boolean {
  return currency == USDG || currency == USDE;
}

export function quoteDecimals(currency: string): i32 {
  if (currency == USDG) return 6;
  return 18; // native, WETH, USDE
}

export function isKnownQuote(currency: string): boolean {
  return isEthQuote(currency) || isUsdQuote(currency);
}

export function bytesToHex(b: Bytes): string {
  return b.toHexString();
}

export function addrToHex(a: Address): string {
  return a.toHexString();
}
