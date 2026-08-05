import {
  TokenCreated,
  TokenDistributed,
} from "../generated/LiquidityLauncher/LiquidityLauncher";
import { Launch } from "../generated/schema";
import { ONE_BI, ZERO_BI } from "./constants";
import {
  getOrCreateCreator,
  getOrCreateToken,
  launchOrigin,
  touchLaunch,
} from "./entities";
import { bumpDay, getGlobal, jsonStr, recordEvent } from "./utils";

/**
 * The earliest possible signal that a token exists.
 *
 * This is log index ~2 of the launch transaction — it fires before the pool is
 * initialized, before liquidity is added, and before TokenDistributed reveals
 * the strategy. A bot watching `launches(orderBy: createdAtTimestamp)` sees the
 * token here, in the same block it is born.
 */
export function handleTokenCreated(event: TokenCreated): void {
  let tokenAddress = event.params.tokenAddress;
  let token = getOrCreateToken(tokenAddress, event);
  let creator = getOrCreateCreator(launchOrigin(event), event);

  let id = tokenAddress.toHexString();
  let launch = Launch.load(id);
  if (launch == null) {
    launch = new Launch(id);
    launch.token = token.id;
    launch.creator = creator.id;
    launch.strategy = null;
    launch.path = "UNKNOWN";
    launch.status = "CREATED";

    launch.createdAtBlock = event.block.number;
    launch.createdAtTimestamp = event.block.timestamp;
    launch.createdAtTx = event.transaction.hash;
    launch.createdAtLogIndex = event.logIndex;

    launch.distributedAmount = ZERO_BI;
    launch.distributedAtBlock = null;
    launch.distributedAtTimestamp = null;
    launch.auction = null;
    launch.pool = null;
    launch.liquidityActiveAtBlock = null;
    launch.liquidityActiveAtTimestamp = null;
    launch.positionRecipient = null;
    launch.isTradeable = false;
    launch.tradeableAtBlock = null;
    launch.tradeableAtTimestamp = null;
    launch.poolSource = "NONE";
    launch.hasTraded = false;
    launch.firstSwapAtBlock = null;
    launch.firstSwapAtTimestamp = null;
    launch.blocksToFirstSwap = null;
    launch.migrationFailedReason = null;
    touchLaunch(launch, event);
    launch.save();

    creator.launchCount = creator.launchCount.plus(ONE_BI);
    creator.lastLaunchTimestamp = event.block.timestamp;
    creator.save();

    let g = getGlobal();
    g.totalLaunches = g.totalLaunches.plus(ONE_BI);
    g.totalTokens = g.totalTokens.plus(ONE_BI);
    g.save();
    bumpDay(event.block.timestamp, "launch");
  }

  recordEvent(
    event,
    "TokenCreated",
    launch.id,
    token.id,
    "{" + jsonStr("tokenAddress", tokenAddress.toHexString()) + "}"
  );
}

/**
 * Supply handed to a strategy. The strategy address is only knowable here — it
 * is a runtime parameter of distributeToken(), not a fixed deployment — which
 * is why strategy events are matched by signature rather than by address.
 */
export function handleTokenDistributed(event: TokenDistributed): void {
  let tokenAddress = event.params.tokenAddress;
  let token = getOrCreateToken(tokenAddress, event);
  let id = tokenAddress.toHexString();

  let launch = Launch.load(id);
  if (launch == null) {
    // depositToken() path: an existing token pushed through the launcher
    // without createToken(). Still a launch; back-fill the row.
    let creator = getOrCreateCreator(launchOrigin(event), event);
    launch = new Launch(id);
    launch.token = token.id;
    launch.creator = creator.id;
    launch.path = "UNKNOWN";
    launch.status = "CREATED";
    launch.createdAtBlock = event.block.number;
    launch.createdAtTimestamp = event.block.timestamp;
    launch.createdAtTx = event.transaction.hash;
    launch.createdAtLogIndex = event.logIndex;
    launch.distributedAmount = ZERO_BI;
    launch.isTradeable = false;
    launch.tradeableAtBlock = null;
    launch.tradeableAtTimestamp = null;
    launch.poolSource = "NONE";
    launch.hasTraded = false;

    creator.launchCount = creator.launchCount.plus(ONE_BI);
    creator.lastLaunchTimestamp = event.block.timestamp;
    creator.save();

    let g = getGlobal();
    g.totalLaunches = g.totalLaunches.plus(ONE_BI);
    g.save();
    bumpDay(event.block.timestamp, "launch");
  }

  launch.strategy = event.params.strategy;
  launch.distributedAmount = event.params.amount;
  launch.distributedAtBlock = event.block.number;
  launch.distributedAtTimestamp = event.block.timestamp;

  // TokenLaunched / AuctionCreated are emitted EARLIER in this same
  // transaction, so by the time we get here the terminal status may already be
  // set. Never downgrade it.
  if (launch.status == "CREATED") launch.status = "DISTRIBUTED";
  touchLaunch(launch, event);
  launch.save();

  recordEvent(
    event,
    "TokenDistributed",
    launch.id,
    token.id,
    "{" +
      jsonStr("tokenAddress", tokenAddress.toHexString()) +
      "," +
      jsonStr("strategy", event.params.strategy.toHexString()) +
      "," +
      jsonStr("amount", event.params.amount.toString()) +
      "}"
  );
}
