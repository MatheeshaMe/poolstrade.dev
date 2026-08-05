import { Address, BigInt, ethereum } from "@graphprotocol/graph-ts";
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
    auction.clearingPrice = ZERO_BI;
    auction.clearingTick = ZERO_BI;
    auction.clearingPriceUpdatedAt = null;
    auction.totalBidAmount = ZERO_BI;
    auction.totalBidETH = ZERO_BD;
    auction.totalBidUSD = ZERO_BD;
    auction.bidCount = ZERO_BI;
    auction.exitCount = ZERO_BI;
    auction.uniqueBidders = ZERO_BI;
    auction.lastBidAtBlock = null;
    auction.lastBidAtTimestamp = null;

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

  auction.totalBidAmount = auction.totalBidAmount.plus(event.params.amount);
  auction.bidCount = auction.bidCount.plus(ONE_BI);
  auction.lastBidAtBlock = event.block.number;
  auction.lastBidAtTimestamp = event.block.timestamp;
  trackBidder(auction, event.params.bidder, event.params.amount);
  refreshAuctionTotals(auction);
  auction.save();

  writeBid(
    event,
    auction,
    "SUBMITTED",
    event.params.bidder,
    event.params.tick,
    event.params.amount,
    event.params.shares
  );
}

export function handleBidExited(event: BidExited): void {
  let auction = Auction.load(event.address.toHexString());
  if (auction == null) return;

  // A withdrawal reduces live demand; clamp so a replayed exit cannot go
  // negative on a BigInt.
  if (auction.totalBidAmount.ge(event.params.amount)) {
    auction.totalBidAmount = auction.totalBidAmount.minus(event.params.amount);
  } else {
    auction.totalBidAmount = ZERO_BI;
  }
  auction.exitCount = auction.exitCount.plus(ONE_BI);
  refreshAuctionTotals(auction);
  auction.save();

  writeBid(
    event,
    auction,
    "EXITED",
    event.params.bidder,
    event.params.tick,
    event.params.amount,
    event.params.refund
  );
}

export function handleTokensClaimed(event: TokensClaimed): void {
  let auction = Auction.load(event.address.toHexString());
  if (auction == null) return;

  writeBid(
    event,
    auction,
    "CLAIMED",
    event.params.bidder,
    event.params.tick,
    event.params.amount,
    ZERO_BI
  );
}

/** The running price discovery result — the number a bot actually wants. */
export function handleClearingPriceUpdated(event: ClearingPriceUpdated): void {
  let auction = Auction.load(event.address.toHexString());
  if (auction == null) return;

  auction.clearingPrice = event.params.clearingPrice;
  auction.clearingTick = event.params.clearingTick;
  auction.clearingPriceUpdatedAt = event.block.timestamp;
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
      jsonStr("clearingPrice", event.params.clearingPrice.toString()) +
      "," +
      jsonStr("clearingTick", event.params.clearingTick.toString()) +
      "}"
  );
}

// ---------------------------------------------------------------------------

function trackBidder(
  auction: Auction,
  bidder: Address,
  amount: BigInt
): void {
  let id = auction.id + "-" + bidder.toHexString();
  let b = AuctionBidder.load(id);
  if (b == null) {
    b = new AuctionBidder(id);
    b.auction = auction.id;
    b.bidder = bidder;
    b.totalAmount = ZERO_BI;
    b.bidCount = ZERO_BI;
    auction.uniqueBidders = auction.uniqueBidders.plus(ONE_BI);
  }
  b.totalAmount = b.totalAmount.plus(amount);
  b.bidCount = b.bidCount.plus(ONE_BI);
  b.save();
}

/** Auctions raise the pool's quote currency, which is native ETH (18 dp). */
function refreshAuctionTotals(auction: Auction): void {
  let g = getGlobal();
  auction.totalBidETH = toDecimal(auction.totalBidAmount, 18);
  auction.totalBidUSD = auction.totalBidETH.times(g.ethPriceUSD);
}

function writeBid(
  event: ethereum.Event,
  auction: Auction,
  kind: string,
  bidder: Address,
  tick: BigInt,
  amount: BigInt,
  extra: BigInt
): void {
  let g = getGlobal();
  let amountETH = toDecimal(amount, 18);

  let bid = new Bid(eventId(event));
  bid.auction = auction.id;
  bid.bidder = bidder;
  bid.kind = kind;
  bid.tick = tick;
  bid.amount = amount;
  bid.amountETH = amountETH;
  bid.amountUSD = amountETH.times(g.ethPriceUSD);
  bid.extra = extra;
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
      jsonStr("amount", amount.toString()) +
      "}"
  );
}
