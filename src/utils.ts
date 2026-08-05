import {
  Address,
  BigDecimal,
  BigInt,
  Bytes,
  ethereum,
} from "@graphprotocol/graph-ts";
import { UERC20 } from "../generated/LiquidityLauncher/UERC20";
import { Global, LaunchEvent, LaunchpadDayData } from "../generated/schema";
import { ONE_BI, ZERO_BD, ZERO_BI } from "./constants";

export function exponentToBigDecimal(decimals: i32): BigDecimal {
  let bd = BigDecimal.fromString("1");
  for (let i = 0; i < decimals; i++) {
    bd = bd.times(BigDecimal.fromString("10"));
  }
  return bd;
}

export function toDecimal(value: BigInt, decimals: i32): BigDecimal {
  if (decimals == 0) return value.toBigDecimal();
  return value.toBigDecimal().div(exponentToBigDecimal(decimals));
}

export function absBI(v: BigInt): BigInt {
  return v.lt(ZERO_BI) ? v.neg() : v;
}

export function safeDiv(a: BigDecimal, b: BigDecimal): BigDecimal {
  if (b.equals(ZERO_BD)) return ZERO_BD;
  return a.div(b);
}

// ---------------------------------------------------------------------------
// Global singleton
// ---------------------------------------------------------------------------

export function getGlobal(): Global {
  let g = Global.load("1");
  if (g == null) {
    g = new Global("1");
    g.ethPriceUSD = ZERO_BD;
    g.ethPriceRefLiquidity = ZERO_BI;
    g.ethPriceRefPool = null;
    g.ethPriceUpdatedAtBlock = ZERO_BI;
    g.totalLaunches = ZERO_BI;
    g.totalLaunchesLive = ZERO_BI;
    g.totalLaunchesAuctioning = ZERO_BI;
    g.totalAuctions = ZERO_BI;
    g.totalTokens = ZERO_BI;
    g.totalCreators = ZERO_BI;
    g.totalSwaps = ZERO_BI;
    g.totalVolumeETH = ZERO_BD;
    g.totalVolumeUSD = ZERO_BD;
    g.save();
  }
  return g as Global;
}

// ---------------------------------------------------------------------------
// Metadata reads — every one is a try_ call. A token that reverts on name() or
// returns garbage must never stop the subgraph; it just lands with null fields.
// ---------------------------------------------------------------------------

export function fetchTokenName(address: Address): string | null {
  let c = UERC20.bind(address);
  let r = c.try_name();
  if (r.reverted) return null;
  return sanitizeString(r.value);
}

export function fetchTokenSymbol(address: Address): string | null {
  let c = UERC20.bind(address);
  let r = c.try_symbol();
  if (r.reverted) return null;
  return sanitizeString(r.value);
}

export function fetchTokenDecimals(address: Address): i32 {
  let c = UERC20.bind(address);
  let r = c.try_decimals();
  // -1 signals "unknown"; callers store null and skip decimal-adjusted math.
  if (r.reverted) return -1;
  let d = r.value;
  if (d < 0 || d > 36) return -1;
  return d;
}

export function fetchTokenTotalSupply(address: Address): BigInt | null {
  let c = UERC20.bind(address);
  let r = c.try_totalSupply();
  if (r.reverted) return null;
  return r.value;
}

/**
 * Postgres rejects null bytes inside text. Launchpad tokens carry attacker-
 * controlled names, so strip them rather than let a write fail the block.
 */
export function sanitizeString(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    let code = s.charCodeAt(i);
    if (code != 0) out += s.charAt(i);
  }
  if (out.length > 512) out = out.substr(0, 512);
  return out;
}

// ---------------------------------------------------------------------------
// Raw event log
// ---------------------------------------------------------------------------

export function eventId(event: ethereum.Event): string {
  return (
    event.transaction.hash.toHexString() + "-" + event.logIndex.toString()
  );
}

export function recordEvent(
  event: ethereum.Event,
  name: string,
  launchId: string | null,
  tokenId: string | null,
  json: string
): void {
  let e = new LaunchEvent(eventId(event));
  e.launch = launchId;
  e.token = tokenId;
  e.eventName = name;
  e.emitter = event.address;
  e.jsonArguments = json;
  e.blockNumber = event.block.number;
  e.timestamp = event.block.timestamp;
  e.transactionHash = event.transaction.hash;
  e.logIndex = event.logIndex;
  e.save();
}

/** Minimal JSON string escaping for values that come from on-chain data. */
export function jsonEscape(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    let ch = s.charAt(i);
    let code = s.charCodeAt(i);
    if (ch == '"') out += '\\"';
    else if (ch == "\\") out += "\\\\";
    else if (code == 10) out += "\\n";
    else if (code == 13) out += "\\r";
    else if (code == 9) out += "\\t";
    else if (code < 32) out += "";
    else out += ch;
  }
  return out;
}

export function jsonStr(key: string, value: string): string {
  return '"' + key + '":"' + jsonEscape(value) + '"';
}

// ---------------------------------------------------------------------------
// Day buckets
// ---------------------------------------------------------------------------

export function getDayData(timestamp: BigInt): LaunchpadDayData {
  let dayId = timestamp.toI32() / 86400;
  let id = dayId.toString();
  let d = LaunchpadDayData.load(id);
  if (d == null) {
    d = new LaunchpadDayData(id);
    d.date = dayId * 86400;
    d.launchCount = ZERO_BI;
    d.liveLaunchCount = ZERO_BI;
    d.auctionCount = ZERO_BI;
    d.newCreators = ZERO_BI;
    d.swapCount = ZERO_BI;
    d.volumeETH = ZERO_BD;
    d.volumeUSD = ZERO_BD;
  }
  return d as LaunchpadDayData;
}

export function bumpDay(timestamp: BigInt, field: string): void {
  let d = getDayData(timestamp);
  if (field == "launch") d.launchCount = d.launchCount.plus(ONE_BI);
  else if (field == "live") d.liveLaunchCount = d.liveLaunchCount.plus(ONE_BI);
  else if (field == "auction") d.auctionCount = d.auctionCount.plus(ONE_BI);
  else if (field == "creator") d.newCreators = d.newCreators.plus(ONE_BI);
  d.save();
}
