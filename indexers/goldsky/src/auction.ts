import { Address, BigInt, Bytes, ethereum } from "@graphprotocol/graph-ts";
import { AuctionCreated } from "../generated/AuctionFactory/ContinuousClearingAuctionFactory";
import {
  BidExited,
  BidSubmitted,
  ClearingPriceUpdated,
  TokensClaimed,
} from "../generated/ContinuousClearingAuction/ContinuousClearingAuction";
import { Auction, AuctionBidder, Bid, Launch } from "../generated/schema";
import { ONE_BI, ZERO_BD, ZERO_BI } from "./constants";
import { touchLaunch } from "./entities";
import {
  bumpDay,
  eventId,
  getGlobal,
  jsonStr,
  recordEvent,
  toDecimal,
} from "./utils";

/**
 * An auction starting is the earliest tradeable signal of all — demand is
 * being expressed before any pool exists. 606 auctions have been created on
 * this chain by three different factory contracts.
 */
export function handleAuctionCreated(event: AuctionCreated): void {
  let auctionId = event.params.auction.toHexString();
  let tokenId = event.params.token.toHexString();

  let auction = Auction.load(auctionId);
  if (auction == null) {
    auction = new Auction(auctionId);
    auction.address = event.params.auction;
    auction.factory = event.address;
    auction.status = "RUNNING";
    auction.tokenAmount = event.params.amount;
    auction.createdAtBlock = event.block.number;
    auction.createdAtTimestamp = event.block.timestamp;
    auction.createdAtTx = event.transaction.hash;
    auction.clearingWord0 = ZERO_BI;
    auction.clearingWord1 = ZERO_BI;
    auction.clearingUpdatedAtBlock = null;
    auction.endBlock = decodeAuctionEndBlock(
      event.params.configData,
      event.block.number
    );
    auction.configDataRaw = event.params.configData.toHexString();
    auction.grossBidWei = ZERO_BI;
    auction.exitedBidWei = ZERO_BI;
    auction.netBidWei = ZERO_BI;
    auction.netBidETH = ZERO_BD;
    auction.netBidUSD = ZERO_BD;
    auction.grossBidETH = ZERO_BD;
    auction.underflowCount = ZERO_BI;
    auction.bidCount = ZERO_BI;
    auction.exitCount = ZERO_BI;
    auction.claimCount = ZERO_BI;
    auction.totalTokensClaimed = ZERO_BI;
    auction.uniqueBidders = ZERO_BI;
    auction.activeBidders = ZERO_BI;
    auction.firstBidAtBlock = null;
    auction.lastBidAtBlock = null;
    auction.lastBidAtTimestamp = null;
    auction.lastActivityAtBlock = event.block.number;

    let g = getGlobal();
    g.totalAuctions = g.totalAuctions.plus(ONE_BI);
    g.save();
    bumpDay(event.block.timestamp, "auction");
  }

  let launch = Launch.load(tokenId);
  if (launch != null) {
    auction.token = tokenId;
    launch.auction = auction.id;
    launch.path = "AUCTION";
    if (launch.status == "CREATED" || launch.status == "DISTRIBUTED") {
      launch.status = "AUCTIONING";
      let g = getGlobal();
      g.totalLaunchesAuctioning = g.totalLaunchesAuctioning.plus(ONE_BI);
      g.save();
    }
    touchLaunch(launch, event);
    launch.save();
  }
  auction.save();

  recordEvent(
    event,
    "AuctionCreated",
    launch == null ? null : launch.id,
    launch == null ? null : tokenId,
    "{" +
      jsonStr("auction", auctionId) +
      "," +
      jsonStr("token", tokenId) +
      "," +
      jsonStr("amount", event.params.amount.toString()) +
      "}"
  );
}

/**
 * Bid handlers are matched by signature with no address filter, because a bid
 * can land in the same block that created its auction — a dynamic template
 * would not be live yet. Any emitter that is not a known Auction costs one
 * store lookup and returns.
 */
export function handleBidSubmitted(event: BidSubmitted): void {
  let auction = Auction.load(event.address.toHexString());
  if (auction == null) return;
  if (alreadyApplied(event)) return;

  // `shares` is the currency leg (native wei, verified == msg.value).
  // `amount` is an internal share-price unit and must never enter a total.
  auction.grossBidWei = auction.grossBidWei.plus(event.params.shares);
  auction.netBidWei = auction.grossBidWei.minus(auction.exitedBidWei);
  auction.bidCount = auction.bidCount.plus(ONE_BI);
  if (auction.firstBidAtBlock === null) {
    auction.firstBidAtBlock = event.block.number;
  }
  auction.lastBidAtBlock = event.block.number;
  auction.lastBidAtTimestamp = event.block.timestamp;
  auction.lastActivityAtBlock = event.block.number;
  trackBidderSubmit(auction, event.params.bidder, event.params.shares);
  refreshAuctionTotals(auction);
  auction.save();

  writeBid(
    event,
    auction,
    "SUBMITTED",
    event.params.bidder,
    event.params.tick,
    event.params.amount,
    event.params.shares,
    ZERO_BI,
    ZERO_BI
  );
}

export function handleBidExited(event: BidExited): void {
  let auction = Auction.load(event.address.toHexString());
  if (auction == null) return;
  if (alreadyApplied(event)) return;

  // `refund` is the currency leg. Clamp the net, but COUNT the clamp: a
  // non-zero underflowCount is the loudest available signal that the unit
  // interpretation is wrong again. The previous version clamped silently and
  // reported 0 demand for a 61-bid auction.
  auction.exitedBidWei = auction.exitedBidWei.plus(event.params.refund);
  let rawNet = auction.grossBidWei.minus(auction.exitedBidWei);
  if (rawNet.lt(ZERO_BI)) {
    auction.underflowCount = auction.underflowCount.plus(ONE_BI);
    auction.netBidWei = ZERO_BI;
  } else {
    auction.netBidWei = rawNet;
  }
  auction.exitCount = auction.exitCount.plus(ONE_BI);
  auction.lastActivityAtBlock = event.block.number;
  trackBidderExit(auction, event.params.bidder, event.params.refund);
  refreshAuctionTotals(auction);
  auction.save();

  writeBid(
    event,
    auction,
    "EXITED",
    event.params.bidder,
    event.params.tick,
    event.params.amount,
    ZERO_BI,
    event.params.refund,
    ZERO_BI
  );
}

export function handleTokensClaimed(event: TokensClaimed): void {
  let auction = Auction.load(event.address.toHexString());
  if (auction == null) return;
  if (alreadyApplied(event)) return;

  // A claim moves TOKENS, not currency. It contributes 0 to every currency
  // aggregate; the previous version priced it as ETH and produced nonsense USD.
  auction.claimCount = auction.claimCount.plus(ONE_BI);
  auction.totalTokensClaimed = auction.totalTokensClaimed.plus(
    event.params.amount
  );
  auction.lastActivityAtBlock = event.block.number;
  trackBidderClaim(auction, event.params.bidder);
  auction.save();

  writeBid(
    event,
    auction,
    "CLAIMED",
    event.params.bidder,
    event.params.tick,
    event.params.amount,
    ZERO_BI,
    ZERO_BI,
    event.params.amount
  );
}

/** The running price discovery result — the number a bot actually wants. */
export function handleClearingPriceUpdated(event: ClearingPriceUpdated): void {
  let auction = Auction.load(event.address.toHexString());
  if (auction == null) return;

  auction.clearingWord0 = event.params.clearingPrice;
  auction.clearingWord1 = event.params.clearingTick;
  auction.clearingUpdatedAtBlock = event.block.number;
  auction.lastActivityAtBlock = event.block.number;
  auction.save();

  let tokenId = auction.token;
  recordEvent(
    event,
    "ClearingPriceUpdated",
    tokenId,
    tokenId,
    "{" +
      jsonStr("auction", auction.id) +
      "," +
      jsonStr("word0", event.params.clearingPrice.toString()) +
      "," +
      jsonStr("word1", event.params.clearingTick.toString()) +
      "}"
  );
}

// ---------------------------------------------------------------------------

/**
 * Has this exact log already been applied to the auction aggregates?
 *
 * Bid rows are keyed by txHash-logIndex so a replay overwrites idempotently,
 * but `auction.grossBidWei.plus(x)` is not. Measured on a partial backfill the
 * aggregates ran ~4% ahead of the rows. Using the row's own existence as the
 * applied-marker makes every accumulator idempotent and turns
 * `aggregate == SUM(rows)` into an invariant.
 */
function alreadyApplied(event: ethereum.Event): boolean {
  return Bid.load(eventId(event)) != null;
}

function getBidder(auction: Auction, bidder: Address): AuctionBidder {
  let id = auction.id + "-" + bidder.toHexString();
  let b = AuctionBidder.load(id);
  if (b == null) {
    b = new AuctionBidder(id);
    b.auction = auction.id;
    b.bidder = bidder;
    b.totalAmount = ZERO_BI;
    b.exitedAmount = ZERO_BI;
    b.netAmount = ZERO_BI;
    b.bidCount = ZERO_BI;
    b.exitCount = ZERO_BI;
    b.claimCount = ZERO_BI;
    b.isActive = false;
    auction.uniqueBidders = auction.uniqueBidders.plus(ONE_BI);
  }
  return b as AuctionBidder;
}

/** Apply an activity edge to the auction's live-bidder count. */
function applyActiveEdge(auction: Auction, was: boolean, now: boolean): void {
  if (now && !was) {
    auction.activeBidders = auction.activeBidders.plus(ONE_BI);
  } else if (!now && was && auction.activeBidders.gt(ZERO_BI)) {
    auction.activeBidders = auction.activeBidders.minus(ONE_BI);
  }
}

function trackBidderSubmit(
  auction: Auction,
  bidder: Address,
  shares: BigInt
): void {
  let b = getBidder(auction, bidder);
  let was = b.isActive;
  b.totalAmount = b.totalAmount.plus(shares);
  b.bidCount = b.bidCount.plus(ONE_BI);
  let net = b.totalAmount.minus(b.exitedAmount);
  b.netAmount = net.gt(ZERO_BI) ? net : ZERO_BI;
  b.isActive = net.gt(ZERO_BI);
  applyActiveEdge(auction, was, b.isActive);
  b.save();
}

/**
 * Exits decrement. The previous version never did, so `totalAmount` was a
 * gross figure presented as live exposure.
 */
function trackBidderExit(
  auction: Auction,
  bidder: Address,
  refund: BigInt
): void {
  let b = getBidder(auction, bidder);
  let was = b.isActive;
  b.exitedAmount = b.exitedAmount.plus(refund);
  b.exitCount = b.exitCount.plus(ONE_BI);
  let net = b.totalAmount.minus(b.exitedAmount);
  b.netAmount = net.gt(ZERO_BI) ? net : ZERO_BI;
  b.isActive = net.gt(ZERO_BI);
  applyActiveEdge(auction, was, b.isActive);
  b.save();
}

function trackBidderClaim(auction: Auction, bidder: Address): void {
  let b = getBidder(auction, bidder);
  b.claimCount = b.claimCount.plus(ONE_BI);
  b.save();
}

/** Auctions raise native ETH (18 dp). Projections of the NET figure. */
function refreshAuctionTotals(auction: Auction): void {
  let g = getGlobal();
  auction.netBidETH = toDecimal(auction.netBidWei, 18);
  auction.netBidUSD = auction.netBidETH.times(g.ethPriceUSD);
  auction.grossBidETH = toDecimal(auction.grossBidWei, 18);
}

/**
 * Scheduled auction end block, from AuctionCreated.configData word[8].
 *
 * The auction contracts are UNVERIFIED, so this layout is inferred. Validated
 * two ways: word[8] sits at creation +316..322 across sampled auctions, and the
 * 20 auctions that actually migrated did so at creation +330..381 (p50 344).
 * Returns null rather than guessing — a wrong countdown is worse than none, and
 * `configDataRaw` is stored verbatim so a better decoder needs no re-sync.
 */
function decodeAuctionEndBlock(
  configData: Bytes,
  createdAt: BigInt
): BigInt | null {
  if (configData.length < 9 * 32) return null;
  let word = Bytes.fromUint8Array(configData.subarray(8 * 32, 9 * 32));
  let v = BigInt.fromUnsignedBytes(
    Bytes.fromUint8Array(Bytes.fromHexString(word.toHexString()).reverse())
  );
  if (v.le(createdAt)) return null;
  if (v.gt(createdAt.plus(BigInt.fromI32(10000000)))) return null;
  return v;
}

function writeBid(
  event: ethereum.Event,
  auction: Auction,
  kind: string,
  bidder: Address,
  tick: BigInt,
  amount: BigInt,
  shares: BigInt,
  refund: BigInt,
  tokensClaimed: BigInt
): void {
  let g = getGlobal();

  // Signed demand delta. `amount` is not money.
  let quoteDelta = ZERO_BI;
  if (kind == "SUBMITTED") quoteDelta = shares;
  else if (kind == "EXITED") quoteDelta = ZERO_BI.minus(refund);
  let amountETH = toDecimal(quoteDelta, 18);

  let bid = new Bid(eventId(event));
  bid.auction = auction.id;
  bid.bidder = bidder;
  bid.kind = kind;
  bid.tick = tick;
  bid.amount = amount;
  bid.shares = shares;
  bid.refund = refund;
  bid.tokensClaimed = tokensClaimed;
  bid.quoteDelta = quoteDelta;
  bid.amountETH = amountETH;
  bid.amountUSD = amountETH.times(g.ethPriceUSD);
  bid.blockNumber = event.block.number;
  bid.timestamp = event.block.timestamp;
  bid.transactionHash = event.transaction.hash;
  bid.logIndex = event.logIndex;
  bid.save();

  let tokenId = auction.token;
  recordEvent(
    event,
    "Bid" + kind,
    tokenId,
    tokenId,
    "{" +
      jsonStr("auction", auction.id) +
      "," +
      jsonStr("bidder", bidder.toHexString()) +
      "," +
      jsonStr("tick", tick.toString()) +
      "," +
      jsonStr("quoteDeltaWei", quoteDelta.toString()) +
      "}"
  );
}
