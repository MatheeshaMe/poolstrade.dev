import { Address, BigInt } from "@graphprotocol/graph-ts";
import {
  DistributionInitialized,
  Migrated,
  MigrationFailed,
  TokenLaunched,
  TokensSplit,
} from "../generated/LaunchStrategy/LaunchStrategy";
import { Auction, Launch, Pool, Token } from "../generated/schema";
import { ADDRESS_ZERO, ONE_BI, ZERO_BD, ZERO_BI } from "./constants";
import { getOrCreateToken, touchLaunch } from "./entities";
import { bumpDay, getGlobal, jsonStr, recordEvent } from "./utils";

/**
 * The moment a launch becomes tradeable.
 *
 * Emitted by the strategy contract in the same transaction as token creation
 * for instant launches, and by migrate() for auction launches. 17+ distinct
 * strategy addresses emit it and more appear continuously, which is exactly
 * why this data source carries no `address` filter.
 */
export function handleTokenLaunched(event: TokenLaunched): void {
  let tokenAddress = event.params.token;
  let poolIdHex = event.params.poolId.toHexString();
  let launchId = tokenAddress.toHexString();

  let launch = Launch.load(launchId);
  if (launch == null) {
    // Never seen the launcher create this token — not a launchpad launch we
    // track. Bail rather than invent a row.
    return;
  }
  let token = getOrCreateToken(tokenAddress, event);

  // PoolManager.Initialize fires earlier in this same transaction, so the Pool
  // normally already exists. It can be missing when the strategy reuses a pool
  // that was already initialized, so build it from the PoolKey as a fallback.
  let pool = Pool.load(poolIdHex);
  if (pool == null) {
    pool = new Pool(poolIdHex);
    pool.poolId = event.params.poolId;
    pool.currency0 = event.params.key.currency0;
    pool.currency1 = event.params.key.currency1;
    pool.fee = event.params.key.fee;
    pool.tickSpacing = event.params.key.tickSpacing;
    pool.hooks = event.params.key.hooks;
    pool.isNativeQuote =
      event.params.key.currency0.toHexString() == ADDRESS_ZERO;
    pool.tokenIsCurrency =
      event.params.key.currency1.toHexString() == launchId ? 1 : 0;
    pool.createdAtBlock = event.block.number;
    pool.createdAtTimestamp = event.block.timestamp;
    pool.createdAtTx = event.transaction.hash;
    pool.initialized = false;
    pool.sqrtPriceX96 = ZERO_BI;
    pool.tick = 0;
    pool.liquidity = ZERO_BI;
    pool.initialLiquidityToken = ZERO_BD;
    pool.initialLiquidityQuote = ZERO_BD;
    pool.initialLiquidityUSD = ZERO_BD;
    pool.volumeETH = ZERO_BD;
    pool.volumeUSD = ZERO_BD;
    pool.feesUSD = ZERO_BD;
    pool.txCount = ZERO_BI;
  }
  pool.token = token.id;
  pool.save();

  let wasLive = launch.status == "LIVE";
  launch.pool = pool.id;
  launch.poolSource = "TOKEN_LAUNCHED";
  launch.positionRecipient = event.params.recipient;
  launch.liquidityActiveAtBlock = event.block.number;
  launch.liquidityActiveAtTimestamp = event.block.timestamp;
  launch.status = "LIVE";
  // Same transaction as creation == instant liquidity, no auction.
  launch.path =
    launch.createdAtTx == event.transaction.hash ? "INSTANT" : "AUCTION";
  touchLaunch(launch, event);
  launch.save();

  if (!wasLive) {
    let g = getGlobal();
    g.totalLaunchesLive = g.totalLaunchesLive.plus(ONE_BI);
    g.save();
    bumpDay(event.block.timestamp, "live");

    let creator = launch.creator;
    let c = loadCreator(creator);
    if (c != null) {
      c.liveLaunchCount = c.liveLaunchCount.plus(ONE_BI);
      c.save();
    }
  }

  recordEvent(
    event,
    "TokenLaunched",
    launch.id,
    token.id,
    "{" +
      jsonStr("poolId", poolIdHex) +
      "," +
      jsonStr("token", launchId) +
      "," +
      jsonStr("recipient", event.params.recipient.toHexString()) +
      "," +
      jsonStr("currency0", event.params.key.currency0.toHexString()) +
      "," +
      jsonStr("currency1", event.params.key.currency1.toHexString()) +
      "," +
      jsonStr("fee", event.params.key.fee.toString()) +
      "," +
      jsonStr("tickSpacing", event.params.key.tickSpacing.toString()) +
      "," +
      jsonStr("hooks", event.params.key.hooks.toHexString()) +
      "}"
  );
}

export function handleDistributionInitialized(
  event: DistributionInitialized
): void {
  let launchId = event.params.token.toHexString();
  let launch = Launch.load(launchId);
  if (launch == null) return;

  if (launch.strategy === null) {
    launch.strategy = event.params.distributor;
  }
  touchLaunch(launch, event);
  launch.save();

  recordEvent(
    event,
    "DistributionInitialized",
    launch.id,
    launchId,
    "{" +
      jsonStr("distributor", event.params.distributor.toHexString()) +
      "," +
      jsonStr("token", launchId) +
      "," +
      jsonStr("totalSupply", event.params.totalSupply.toString()) +
      "}"
  );
}

/**
 * The auction path completing: the clearing price is fixed and the v4 pool is
 * initialized at it. The event carries no token, but `initializer` is always
 * the auction contract — verified across all 133 migrations and 17 failures on
 * this chain — so the launch is recovered through the Auction entity.
 */
export function handleMigrated(event: Migrated): void {
  let auction = Auction.load(event.params.initializer.toHexString());
  if (auction == null) return;

  auction.status = "MIGRATED";
  auction.save();

  let tokenId = auction.token;
  if (tokenId === null) return;
  let launch = Launch.load(tokenId!);
  if (launch == null) return;

  let poolIdHex = event.params.poolId.toHexString();
  let pool = Pool.load(poolIdHex);
  if (pool != null) {
    pool.token = tokenId;
    pool.save();
    launch.pool = pool.id;
    launch.poolSource = "MIGRATED";
  }

  let wasLive = launch.status == "LIVE";
  launch.status = "LIVE";
  launch.path = "AUCTION";
  launch.liquidityActiveAtBlock = event.block.number;
  launch.liquidityActiveAtTimestamp = event.block.timestamp;
  touchLaunch(launch, event);
  launch.save();

  let g = getGlobal();
  if (!wasLive) {
    g.totalLaunchesLive = g.totalLaunchesLive.plus(ONE_BI);
    bumpDay(event.block.timestamp, "live");
  }
  if (g.totalLaunchesAuctioning.gt(ZERO_BI)) {
    g.totalLaunchesAuctioning = g.totalLaunchesAuctioning.minus(ONE_BI);
  }
  g.save();

  recordEvent(
    event,
    "Migrated",
    launch.id,
    tokenId,
    "{" +
      jsonStr("initializer", event.params.initializer.toHexString()) +
      "," +
      jsonStr("poolId", poolIdHex) +
      "," +
      jsonStr(
        "initialSqrtPriceX96",
        event.params.initialSqrtPriceX96.toString()
      ) +
      "}"
  );
}

export function handleMigrationFailed(event: MigrationFailed): void {
  let auction = Auction.load(event.params.initializer.toHexString());
  if (auction == null) return;

  auction.status = "MIGRATION_FAILED";
  auction.save();

  let tokenId = auction.token;
  if (tokenId === null) return;
  let launch = Launch.load(tokenId!);
  if (launch == null) return;

  // A launch that already went live cannot be un-launched by a later failure.
  if (launch.status != "LIVE") {
    launch.status = "MIGRATION_FAILED";
    let g = getGlobal();
    if (g.totalLaunchesAuctioning.gt(ZERO_BI)) {
      g.totalLaunchesAuctioning = g.totalLaunchesAuctioning.minus(ONE_BI);
      g.save();
    }
  }
  launch.migrationFailedReason = event.params.reason;
  touchLaunch(launch, event);
  launch.save();

  recordEvent(
    event,
    "MigrationFailed",
    launch.id,
    tokenId,
    "{" +
      jsonStr("initializer", event.params.initializer.toHexString()) +
      "," +
      jsonStr("reason", event.params.reason.toHexString()) +
      "}"
  );
}

/** TokenSplitter distribution — tokens go to recipients, no pool is created. */
export function handleTokensSplit(event: TokensSplit): void {
  let launchId = event.params.token.toHexString();
  let launch = Launch.load(launchId);
  if (launch == null) return;

  if (launch.status == "CREATED" || launch.status == "DISTRIBUTED") {
    launch.status = "SPLIT";
    launch.path = "SPLIT";
  }
  touchLaunch(launch, event);
  launch.save();

  recordEvent(
    event,
    "TokensSplit",
    launch.id,
    launchId,
    "{" +
      jsonStr("token", launchId) +
      "," +
      jsonStr("totalSupply", event.params.totalSupply.toString()) +
      "," +
      jsonStr("recipients", event.params.recipients.toString()) +
      "}"
  );
}

// Small helper so the null-check stays in one place.
import { Creator } from "../generated/schema";
function loadCreator(id: string): Creator | null {
  return Creator.load(id);
}
