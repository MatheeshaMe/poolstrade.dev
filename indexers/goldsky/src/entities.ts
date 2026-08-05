import {
  Address,
  BigInt,
  Value,
  ValueKind,
  ethereum,
} from "@graphprotocol/graph-ts";
import { Creator, Launch, Token } from "../generated/schema";
import { ONE_BI, ZERO_BD, ZERO_BI } from "./constants";
import {
  bumpDay,
  fetchTokenDecimals,
  fetchTokenName,
  fetchTokenSymbol,
  fetchTokenTotalSupply,
  getGlobal,
} from "./utils";

export function getOrCreateCreator(
  address: Address,
  event: ethereum.Event
): Creator {
  let id = address.toHexString();
  let c = Creator.load(id);
  if (c == null) {
    c = new Creator(id);
    c.address = address;
    c.launchCount = ZERO_BI;
    c.liveLaunchCount = ZERO_BI;
    c.firstLaunchTimestamp = event.block.timestamp;
    c.lastLaunchTimestamp = event.block.timestamp;
    c.totalVolumeUSD = ZERO_BD;
    c.save();

    let g = getGlobal();
    g.totalCreators = g.totalCreators.plus(ONE_BI);
    g.save();
    bumpDay(event.block.timestamp, "creator");
  }
  return c as Creator;
}

/**
 * The creator is the EOA that sent the launch transaction.
 *
 * Note: UERC20 exposes a `creator()` view, but on this deployment it returns
 * the LiquidityLauncher itself for every launchpad token — using it would file
 * all 1,300+ launches under one "creator" and silently break creator queries.
 * Verified against token 0xf188...2877, whose creator() is 0x00004c4c... while
 * the actual launcher was 0xbfe1b266....
 */
export function launchOrigin(event: ethereum.Event): Address {
  return event.transaction.from;
}

export function getOrCreateToken(
  address: Address,
  event: ethereum.Event
): Token {
  let id = address.toHexString();
  let t = Token.load(id);
  if (t != null)   t.save();
  return t as Token;

  let creator = getOrCreateCreator(launchOrigin(event), event);

  t = new Token(id);
  t.address = address;
  t.creator = creator.id;

  // All four reads are try_ calls; a token that reverts lands with nulls.
  t.name = fetchTokenName(address);
  t.symbol = fetchTokenSymbol(address);
  // graph-ts generates `set decimals(value: i32)` for a nullable Int, so
  // assigning null here would silently coerce to 0 — and 0 decimals would then
  // scale every price for this token by 10^18. Write a real null instead.
  let dec = fetchTokenDecimals(address);
  if (dec >= 0) {
    t.decimals = dec;
  } else {
    t.set("decimals", Value.fromNull());
  }
  t.totalSupply = fetchTokenTotalSupply(address);

  t.description = null;
  t.website = null;
  t.image = null;

  t.firstSeenBlock = event.block.number;
  t.firstSeenTimestamp = event.block.timestamp;

  t.priceETH = ZERO_BD;
  t.priceUSD = ZERO_BD;
  t.marketCapUSD = ZERO_BD;
  t.initialPriceETH = ZERO_BD;
  t.initialPriceUSD = ZERO_BD;
  t.priceMultiple = ZERO_BD;
  t.athPriceUSD = ZERO_BD;
  t.athAtTimestamp = null;

  t.volumeETH = ZERO_BD;
  t.volumeUSD = ZERO_BD;
  t.txCount = ZERO_BI;
  t.buyCount = ZERO_BI;
  t.sellCount = ZERO_BI;
  t.uniqueTraders = ZERO_BI;
  t.save();

  return t as Token;
}

export function touchLaunch(launch: Launch, event: ethereum.Event): void {
  launch.updatedAtBlock = event.block.number;
  launch.updatedAtTimestamp = event.block.timestamp;
}

/**
 * Decimals to use for math when the token never answered decimals().
 *
 * Read through the raw store value, not the generated getter: for a nullable
 * Int that getter returns 0 for both "unset" and "genuinely zero", and 0 here
 * would corrupt every price and volume figure for the token.
 */
export function tokenDecimalsOr18(token: Token): i32 {
  let v = token.get("decimals");
  if (v == null || v.kind == ValueKind.NULL) return 18;
  return v.toI32();
}
