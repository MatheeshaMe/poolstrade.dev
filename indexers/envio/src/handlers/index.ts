import { BigDecimal, indexer } from "envio";
import type { Pool, Token } from "envio";
import type { Ctx, Meta } from "../context.js";
import {
  ADDRESS_ZERO,
  ETH_USD_MAX,
  ETH_USD_MIN,
  ETH_USD_REF_STABLE_DECIMALS,
  ONE_BI,
  ZERO_BD,
  ZERO_BI,
  isEthQuote,
  isKnownQuote,
  isRefPool,
  isUsdQuote,
  lc,
  quoteDecimals,
} from "../constants.js";
import {
  getGlobal,
  getOrCreateCreator,
  getOrCreateToken,
  jsonStr,
  recordEvent,
  tokenDecimalsOr18,
  touchLaunch,
  updateDayData,
  updateTokenHourData,
} from "../entities.js";
import {
  absBigInt,
  amountsForLiquidity,
  exponentToBigDecimal,
  price0Per1,
  price1Per0,
  toDecimal,
} from "../pricing.js";
import { sanitize } from "../effects.js";
// Side-effect import: registers the ERC-20 Transfer handler. `handlers` in
// config.yaml points at this module, so anything not reachable from here is
// never registered — and envio fails silently rather than loudly when that
// happens.
import "./transfers.js";

/**
 * Scheduled auction end block, decoded from AuctionCreated.configData word[8].
 *
 * The auction contracts are UNVERIFIED, so this layout is inferred, not read
 * from an ABI. It is validated two ways: word[8] sits at creation +316..322
 * blocks across sampled auctions, and the 20 auctions that actually migrated
 * did so at creation +330..381 blocks (p50 344) — i.e. just after word[8].
 *
 * Decodes defensively and returns undefined rather than guessing: a wrong
 * countdown is worse than no countdown. `configDataRaw` is stored verbatim so
 * a better decoder can be applied later without a re-sync.
 */
function decodeAuctionEndBlock(configData: string, createdAt: bigint): bigint | undefined {
  const hex = configData.startsWith("0x") ? configData.slice(2) : configData;
  const WORD = 64;
  if (hex.length < 9 * WORD) return undefined;
  let v: bigint;
  try {
    v = BigInt("0x" + hex.slice(8 * WORD, 9 * WORD));
  } catch {
    return undefined;
  }
  // Must be a future block within a sane horizon (~11.5 days at 0.1s/block).
  if (v <= createdAt || v > createdAt + 10_000_000n) return undefined;
  return v;
}

/** Normalise the per-event facts once, so helpers never touch `event` shape. */
function meta(event: {
  block: { number: number; timestamp: number };
  transaction: { hash: string; from: string | undefined };
  logIndex: number;
  srcAddress: string;
}): Meta {
  return {
    block: BigInt(event.block.number),
    timestamp: BigInt(event.block.timestamp),
    txHash: lc(event.transaction.hash),
    logIndex: BigInt(event.logIndex),
    origin: lc(event.transaction.from ?? ADDRESS_ZERO),
    emitter: lc(event.srcAddress),
  };
}

function safeDiv(a: BigDecimal, b: BigDecimal): BigDecimal {
  return b.isZero() ? ZERO_BD : a.div(b);
}

// ===========================================================================
// LiquidityLauncher — the earliest possible signal that a token exists
// ===========================================================================

/**
 * Log index ~2 of the launch transaction: before the pool is initialized,
 * before liquidity is added, before TokenDistributed reveals the strategy.
 */
indexer.onEvent(
  { contract: "LiquidityLauncher", event: "TokenCreated" },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const id = lc(event.params.tokenAddress);

    const creator = await getOrCreateCreator(ctx, m.origin, m);
    const token = await getOrCreateToken(ctx, id, creator.id, m);
    ctx.Token.set(token);

    const existing = await ctx.Launch.get(id);
    if (!existing) {
      ctx.Launch.set({
        id,
        token_id: token.id,
        creator_id: creator.id,
        strategy: undefined,
        path: "UNKNOWN",
        status: "CREATED",
        createdAtBlock: m.block,
        createdAtTimestamp: m.timestamp,
        createdAtTx: m.txHash,
        createdAtLogIndex: m.logIndex,
        distributedAmount: ZERO_BI,
        distributedAtBlock: undefined,
        distributedAtTimestamp: undefined,
        auction_id: undefined,
        pool_id: undefined,
        liquidityActiveAtBlock: undefined,
        liquidityActiveAtTimestamp: undefined,
        positionRecipient: undefined,
        hasTraded: false,
        firstSwapAtBlock: undefined,
        firstSwapAtTimestamp: undefined,
        blocksToFirstSwap: undefined,
        migrationFailedReason: undefined,
        isTradeable: false,
        tradeableAtBlock: undefined,
        tradeableAtTimestamp: undefined,
        poolSource: "NONE",
        updatedAtBlock: m.block,
        updatedAtTimestamp: m.timestamp,
      });

      ctx.Creator.set({
        ...creator,
        launchCount: creator.launchCount + ONE_BI,
        lastLaunchTimestamp: m.timestamp,
      });

      const g = await getGlobal(ctx);
      ctx.GlobalStats.set({
        ...g,
        totalLaunches: g.totalLaunches + ONE_BI,
        totalTokens: g.totalTokens + ONE_BI,
      });
      await updateDayData(ctx, m, { launch: ONE_BI });
    }

    recordEvent(ctx, m, "TokenCreated", id, id, `{${jsonStr("tokenAddress", id)}}`);
  }
);

/**
 * Supply handed to a strategy. The strategy address is only knowable here — it
 * is a runtime parameter of distributeToken(), not a fixed deployment.
 */
indexer.onEvent(
  { contract: "LiquidityLauncher", event: "TokenDistributed" },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const id = lc(event.params.tokenAddress);
    const strategy = lc(event.params.strategy);

    let launch = await ctx.Launch.get(id);

    if (!launch) {
      // depositToken() path: an existing token pushed through the launcher
      // without createToken(). Still a launch; back-fill the row.
      const creator = await getOrCreateCreator(ctx, m.origin, m);
      const token = await getOrCreateToken(ctx, id, creator.id, m);
      ctx.Token.set(token);

      launch = {
        id,
        token_id: token.id,
        creator_id: creator.id,
        strategy: undefined,
        path: "UNKNOWN",
        status: "CREATED",
        createdAtBlock: m.block,
        createdAtTimestamp: m.timestamp,
        createdAtTx: m.txHash,
        createdAtLogIndex: m.logIndex,
        distributedAmount: ZERO_BI,
        distributedAtBlock: undefined,
        distributedAtTimestamp: undefined,
        auction_id: undefined,
        pool_id: undefined,
        liquidityActiveAtBlock: undefined,
        liquidityActiveAtTimestamp: undefined,
        positionRecipient: undefined,
        hasTraded: false,
        firstSwapAtBlock: undefined,
        firstSwapAtTimestamp: undefined,
        blocksToFirstSwap: undefined,
        migrationFailedReason: undefined,
        isTradeable: false,
        tradeableAtBlock: undefined,
        tradeableAtTimestamp: undefined,
        poolSource: "NONE",
        updatedAtBlock: m.block,
        updatedAtTimestamp: m.timestamp,
      };

      ctx.Creator.set({
        ...creator,
        launchCount: creator.launchCount + ONE_BI,
        lastLaunchTimestamp: m.timestamp,
      });
      const g = await getGlobal(ctx);
      ctx.GlobalStats.set({ ...g, totalLaunches: g.totalLaunches + ONE_BI });
      await updateDayData(ctx, m, { launch: ONE_BI });
    }

    // TokenLaunched / AuctionCreated are emitted EARLIER in this same
    // transaction, so the terminal status may already be set. Never downgrade.
    ctx.Launch.set(
      touchLaunch(
        {
          ...launch,
          strategy,
          distributedAmount: event.params.amount,
          distributedAtBlock: m.block,
          distributedAtTimestamp: m.timestamp,
          status: launch.status === "CREATED" ? "DISTRIBUTED" : launch.status,
        },
        m
      )
    );

    recordEvent(
      ctx,
      m,
      "TokenDistributed",
      id,
      id,
      `{${jsonStr("tokenAddress", id)},${jsonStr("strategy", strategy)},${jsonStr(
        "amount",
        event.params.amount.toString()
      )}}`
    );
  }
);

// ===========================================================================
// Token factory (wildcard) — free metadata, no contract call
// ===========================================================================

indexer.onEvent(
  { contract: "TokenFactory", event: "FactoryTokenCreated", wildcard: true },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const id = lc(event.params.tokenAddress);

    const creator = await getOrCreateCreator(ctx, m.origin, m);
    const token = await getOrCreateToken(ctx, id, creator.id, m);

    const description = sanitize(event.params.metadata.description);
    const website = sanitize(event.params.metadata.website);
    const image = sanitize(event.params.metadata.image);

    ctx.Token.set({
      ...token,
      description: description || undefined,
      website: website || undefined,
      image: image || undefined,
    });

    recordEvent(
      ctx,
      m,
      "FactoryTokenCreated",
      undefined,
      id,
      `{${jsonStr("tokenAddress", id)},${jsonStr(
        "description",
        description
      )},${jsonStr("website", website)},${jsonStr("image", image)}}`
    );
  }
);

// ===========================================================================
// Strategies (wildcard) — 17 distinct contracts and counting
// ===========================================================================

/** The moment a launch becomes tradeable. */
indexer.onEvent(
  { contract: "LaunchStrategy", event: "TokenLaunched", wildcard: true },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const launchId = lc(event.params.token);
    const poolId = lc(event.params.poolId);

    const launch = await ctx.Launch.get(launchId);
    // Never seen the launcher create this token — not a launch we track.
    if (!launch) return;

    const token = await getOrCreateToken(ctx, launchId, launch.creator_id, m);
    ctx.Token.set(token);

    const key = event.params.key;
    const currency0 = lc(key.currency0);
    const currency1 = lc(key.currency1);

    // PoolManager.Initialize fires earlier in this same transaction, so the
    // Pool normally exists. It can be missing when the strategy reuses a pool
    // that was already initialized, so build it from the PoolKey as a fallback.
    const existingPool = await ctx.Pool.get(poolId);
    const pool: Pool = existingPool
      ? { ...existingPool, token_id: token.id }
      : {
          id: poolId,
          poolId,
          token_id: token.id,
          currency0,
          currency1,
          fee: Number(key.fee),
          tickSpacing: Number(key.tickSpacing),
          hooks: lc(key.hooks),
          isNativeQuote: currency0 === ADDRESS_ZERO,
          tokenIsCurrency: currency1 === launchId ? 1 : 0,
          createdAtBlock: m.block,
          createdAtTimestamp: m.timestamp,
          createdAtTx: m.txHash,
          initialized: false,
          sqrtPriceX96: ZERO_BI,
          tick: 0,
          liquidity: ZERO_BI,
          initialLiquidityToken: ZERO_BD,
          initialLiquidityQuote: ZERO_BD,
          initialLiquidityUSD: ZERO_BD,
          volumeETH: ZERO_BD,
          volumeUSD: ZERO_BD,
          feesUSD: ZERO_BD,
          txCount: ZERO_BI,
        };
    ctx.Pool.set(pool);

    const wasLive = launch.status === "LIVE";
    ctx.Launch.set(
      touchLaunch(
        {
          ...launch,
          pool_id: pool.id,
          poolSource: "TOKEN_LAUNCHED",
          positionRecipient: lc(event.params.recipient),
          liquidityActiveAtBlock: m.block,
          liquidityActiveAtTimestamp: m.timestamp,
          status: "LIVE",
          // Same transaction as creation == instant liquidity, no auction.
          path: launch.createdAtTx === m.txHash ? "INSTANT" : "AUCTION",
        },
        m
      )
    );

    if (!wasLive) {
      const g = await getGlobal(ctx);
      ctx.GlobalStats.set({ ...g, totalLaunchesLive: g.totalLaunchesLive + ONE_BI });
      await updateDayData(ctx, m, { liveLaunch: ONE_BI });

      const c = await ctx.Creator.get(launch.creator_id);
      if (c) {
        ctx.Creator.set({ ...c, liveLaunchCount: c.liveLaunchCount + ONE_BI });
      }
    }

    recordEvent(
      ctx,
      m,
      "TokenLaunched",
      launchId,
      token.id,
      `{${jsonStr("poolId", poolId)},${jsonStr("token", launchId)},${jsonStr(
        "recipient",
        lc(event.params.recipient)
      )},${jsonStr("currency0", currency0)},${jsonStr(
        "currency1",
        currency1
      )},${jsonStr("fee", key.fee.toString())},${jsonStr(
        "tickSpacing",
        key.tickSpacing.toString()
      )},${jsonStr("hooks", lc(key.hooks))}}`
    );
  }
);

indexer.onEvent(
  {
    contract: "LaunchStrategy",
    event: "DistributionInitialized",
    wildcard: true,
  },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const launchId = lc(event.params.token);

    const launch = await ctx.Launch.get(launchId);
    if (!launch) return;

    ctx.Launch.set(
      touchLaunch(
        {
          ...launch,
          strategy: launch.strategy ?? lc(event.params.distributor),
        },
        m
      )
    );

    recordEvent(
      ctx,
      m,
      "DistributionInitialized",
      launchId,
      launchId,
      `{${jsonStr("distributor", lc(event.params.distributor))},${jsonStr(
        "token",
        launchId
      )},${jsonStr("totalSupply", event.params.totalSupply.toString())}}`
    );
  }
);

/**
 * The auction path completing. The event carries no token, but `initializer` is
 * always the auction contract, so the launch is recovered through the Auction.
 */
indexer.onEvent(
  { contract: "LaunchStrategy", event: "Migrated", wildcard: true },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const auctionId = lc(event.params.initializer);

    const auction = await ctx.Auction.get(auctionId);
    if (!auction) return;
    ctx.Auction.set({ ...auction, status: "MIGRATED" });

    const tokenId = auction.token_id;
    if (!tokenId) return;
    const launch = await ctx.Launch.get(tokenId);
    if (!launch) return;

    // Deliberately does NOT read a poolId out of this event.
    //
    // The indexed param is a PoolKey tuple, so on-chain it exists only as
    // keccak(abi.encode(key)) — the preimage is not in the log and cannot be
    // recovered. Envio types `params.key` as a decoded struct, but there is
    // nothing to decode it from, so trusting it would be inventing data.
    //
    // The pool is already known: PoolManager.Initialize fires in this same
    // transaction with the real poolId and links it to the launch. Migrated's
    // job here is only to mark the lifecycle transition.
    const poolRef = launch.pool_id;

    const wasLive = launch.status === "LIVE";
    ctx.Launch.set(
      touchLaunch(
        {
          ...launch,
          pool_id: poolRef,
          poolSource: poolRef ? "MIGRATED" : launch.poolSource,
          status: "LIVE",
          path: "AUCTION",
          liquidityActiveAtBlock: m.block,
          liquidityActiveAtTimestamp: m.timestamp,
        },
        m
      )
    );

    const g = await getGlobal(ctx);
    ctx.GlobalStats.set({
      ...g,
      totalLaunchesLive: wasLive
        ? g.totalLaunchesLive
        : g.totalLaunchesLive + ONE_BI,
      totalLaunchesAuctioning:
        g.totalLaunchesAuctioning > ZERO_BI
          ? g.totalLaunchesAuctioning - ONE_BI
          : ZERO_BI,
    });
    if (!wasLive) await updateDayData(ctx, m, { liveLaunch: ONE_BI });

    recordEvent(
      ctx,
      m,
      "Migrated",
      tokenId,
      tokenId,
      `{${jsonStr("initializer", auctionId)},${jsonStr(
        "pool",
        poolRef ?? ""
      )},${jsonStr(
        "initialSqrtPriceX96",
        event.params.initialSqrtPriceX96.toString()
      )}}`
    );
  }
);

indexer.onEvent(
  { contract: "LaunchStrategy", event: "MigrationFailed", wildcard: true },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const auctionId = lc(event.params.initializer);

    const auction = await ctx.Auction.get(auctionId);
    if (!auction) return;
    ctx.Auction.set({ ...auction, status: "MIGRATION_FAILED" });

    const tokenId = auction.token_id;
    if (!tokenId) return;
    const launch = await ctx.Launch.get(tokenId);
    if (!launch) return;

    // A launch that already went live cannot be un-launched by a later failure.
    const stillPending = launch.status !== "LIVE";
    if (stillPending) {
      const g = await getGlobal(ctx);
      if (g.totalLaunchesAuctioning > ZERO_BI) {
        ctx.GlobalStats.set({
          ...g,
          totalLaunchesAuctioning: g.totalLaunchesAuctioning - ONE_BI,
        });
      }
    }

    ctx.Launch.set(
      touchLaunch(
        {
          ...launch,
          status: stillPending ? "MIGRATION_FAILED" : launch.status,
          migrationFailedReason: lc(event.params.reason),
        },
        m
      )
    );

    recordEvent(
      ctx,
      m,
      "MigrationFailed",
      tokenId,
      tokenId,
      `{${jsonStr("initializer", auctionId)},${jsonStr(
        "reason",
        lc(event.params.reason)
      )}}`
    );
  }
);

/** TokenSplitter distribution — tokens go to recipients, no pool is created. */
indexer.onEvent(
  { contract: "LaunchStrategy", event: "TokensSplit", wildcard: true },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const launchId = lc(event.params.token);

    const launch = await ctx.Launch.get(launchId);
    if (!launch) return;

    const pending =
      launch.status === "CREATED" || launch.status === "DISTRIBUTED";
    ctx.Launch.set(
      touchLaunch(
        {
          ...launch,
          status: pending ? "SPLIT" : launch.status,
          path: pending ? "SPLIT" : launch.path,
        },
        m
      )
    );

    recordEvent(
      ctx,
      m,
      "TokensSplit",
      launchId,
      launchId,
      `{${jsonStr("token", launchId)},${jsonStr(
        "totalSupply",
        event.params.totalSupply.toString()
      )},${jsonStr("recipients", event.params.recipients.toString())}}`
    );
  }
);

// ===========================================================================
// Continuous clearing auction (wildcard)
// ===========================================================================

indexer.onEvent(
  { contract: "AuctionFactory", event: "AuctionCreated", wildcard: true },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const auctionId = lc(event.params.auction);
    const tokenId = lc(event.params.token);

    let auction = await ctx.Auction.get(auctionId);
    if (!auction) {
      auction = {
        id: auctionId,
        address: auctionId,
        factory: m.emitter,
        token_id: undefined,
        status: "RUNNING",
        tokenAmount: event.params.amount,
        createdAtBlock: m.block,
        createdAtTimestamp: m.timestamp,
        createdAtTx: m.txHash,
        clearingWord0: ZERO_BI,
        clearingWord1: ZERO_BI,
        clearingUpdatedAtBlock: undefined,
        endBlock: decodeAuctionEndBlock(event.params.configData, m.block),
        configDataRaw: event.params.configData,
        grossBidWei: ZERO_BI,
        exitedBidWei: ZERO_BI,
        netBidWei: ZERO_BI,
        netBidETH: ZERO_BD,
        netBidUSD: ZERO_BD,
        grossBidETH: ZERO_BD,
        underflowCount: ZERO_BI,
        bidCount: ZERO_BI,
        exitCount: ZERO_BI,
        claimCount: ZERO_BI,
        totalTokensClaimed: ZERO_BI,
        uniqueBidders: ZERO_BI,
        activeBidders: ZERO_BI,
        firstBidAtBlock: undefined,
        lastBidAtBlock: undefined,
        lastBidAtTimestamp: undefined,
        lastActivityAtBlock: m.block,
      };
      const g = await getGlobal(ctx);
      ctx.GlobalStats.set({ ...g, totalAuctions: g.totalAuctions + ONE_BI });
      await updateDayData(ctx, m, { auction: ONE_BI });
    }

    const launch = await ctx.Launch.get(tokenId);
    if (launch) {
      auction = { ...auction, token_id: tokenId };
      const pending =
        launch.status === "CREATED" || launch.status === "DISTRIBUTED";
      if (pending) {
        const g = await getGlobal(ctx);
        ctx.GlobalStats.set({
          ...g,
          totalLaunchesAuctioning: g.totalLaunchesAuctioning + ONE_BI,
        });
      }
      ctx.Launch.set(
        touchLaunch(
          {
            ...launch,
            auction_id: auction.id,
            path: "AUCTION",
            status: pending ? "AUCTIONING" : launch.status,
          },
          m
        )
      );
    }
    ctx.Auction.set(auction);

    recordEvent(
      ctx,
      m,
      "AuctionCreated",
      launch ? tokenId : undefined,
      launch ? tokenId : undefined,
      `{${jsonStr("auction", auctionId)},${jsonStr("token", tokenId)},${jsonStr(
        "amount",
        event.params.amount.toString()
      )}}`
    );
  }
);

/**
 * Bids are matched by signature with no address filter, because a bid can land
 * in the same block that created its auction — a dynamically registered
 * contract would not be live yet. A non-auction emitter costs one lookup.
 */
/**
 * Has this exact log already been applied to the auction aggregates?
 *
 * Bid rows are keyed by `txHash-logIndex`, so `set()` on a replay is idempotent
 * — but `Auction.grossBidWei + x` is NOT. Measured on a partial backfill, the
 * aggregates ran ~4% ahead of the rows (953 vs 913 submits, 847 vs 808 exits,
 * 587 vs 563 claims), i.e. some events were counted without producing a row.
 *
 * Using the row's own existence as the applied-marker makes every accumulator
 * idempotent and ties the aggregate to the rows by construction, so
 * `aggregate == SUM(rows)` becomes an invariant instead of a hope. One extra
 * read per bid event; bids are a few thousand rows chain-wide.
 */
async function alreadyApplied(ctx: Ctx, m: Meta): Promise<boolean> {
  return (await ctx.Bid.get(`${m.txHash}-${m.logIndex}`)) !== undefined;
}

async function writeBid(
  ctx: Ctx,
  m: Meta,
  auctionId: string,
  kind: "SUBMITTED" | "EXITED" | "CLAIMED",
  bidder: string,
  tick: bigint,
  amount: bigint,
  shares: bigint,
  refund: bigint,
  tokensClaimed: bigint
): Promise<void> {
  const g = await getGlobal(ctx);

  // Signed demand delta. `amount` is NOT money — it is an internal share-price
  // unit that varies by orders of magnitude between events. The currency legs
  // are `shares` (in) and `refund` (out), both native wei, verified against
  // msg.value. A CLAIMED row moves tokens, not currency, so its delta is 0 and
  // its USD value is 0 rather than a meaningless number.
  const quoteDelta = kind === "SUBMITTED" ? shares : kind === "EXITED" ? -refund : ZERO_BI;
  const amountETH = toDecimal(quoteDelta, 18);

  ctx.Bid.set({
    id: `${m.txHash}-${m.logIndex}`,
    auction_id: auctionId,
    bidder,
    kind,
    tick,
    amount,
    shares,
    refund,
    tokensClaimed,
    quoteDelta,
    amountETH,
    amountUSD: amountETH.times(g.ethPriceUSD),
    blockNumber: m.block,
    timestamp: m.timestamp,
    transactionHash: m.txHash,
    logIndex: m.logIndex,
  });

  const auction = await ctx.Auction.get(auctionId);
  const tokenId = auction?.token_id;
  recordEvent(
    ctx,
    m,
    `Bid${kind}`,
    tokenId,
    tokenId,
    `{${jsonStr("auction", auctionId)},${jsonStr("bidder", bidder)},${jsonStr(
      "tick",
      tick.toString()
    )},${jsonStr("quoteDeltaWei", quoteDelta.toString())}}`
  );
}

/** Recompute the decimal/USD projections of net demand. Native ETH, 18 dp. */
async function demandProjection(
  ctx: Ctx,
  netBidWei: bigint,
  grossBidWei: bigint
): Promise<{ netBidETH: BigDecimal; netBidUSD: BigDecimal; grossBidETH: BigDecimal }> {
  const g = await getGlobal(ctx);
  const netBidETH = toDecimal(netBidWei, 18);
  return {
    netBidETH,
    netBidUSD: netBidETH.times(g.ethPriceUSD),
    grossBidETH: toDecimal(grossBidWei, 18),
  };
}

indexer.onEvent(
  { contract: "ContinuousClearingAuction", event: "BidSubmitted", wildcard: true },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const auctionId = m.emitter;

    const auction = await ctx.Auction.get(auctionId);
    if (!auction) return;
    if (await alreadyApplied(ctx, m)) return;

    const bidder = lc(event.params.bidder);
    const bidderId = `${auctionId}-${bidder}`;
    const existing = await ctx.AuctionBidder.get(bidderId);

    const shares = event.params.shares;
    const grossBidWei = auction.grossBidWei + shares;
    const netBidWei = grossBidWei - auction.exitedBidWei;
    const proj = await demandProjection(ctx, netBidWei, grossBidWei);

    const netAmount = (existing?.totalAmount ?? ZERO_BI) + shares - (existing?.exitedAmount ?? ZERO_BI);
    const wasActive = existing?.isActive ?? false;
    const isActive = netAmount > ZERO_BI;

    ctx.AuctionBidder.set({
      id: bidderId,
      auction_id: auctionId,
      bidder,
      totalAmount: (existing?.totalAmount ?? ZERO_BI) + shares,
      exitedAmount: existing?.exitedAmount ?? ZERO_BI,
      netAmount: netAmount > ZERO_BI ? netAmount : ZERO_BI,
      bidCount: (existing?.bidCount ?? ZERO_BI) + ONE_BI,
      exitCount: existing?.exitCount ?? ZERO_BI,
      claimCount: existing?.claimCount ?? ZERO_BI,
      isActive,
    });

    ctx.Auction.set({
      ...auction,
      grossBidWei,
      netBidWei,
      ...proj,
      bidCount: auction.bidCount + ONE_BI,
      firstBidAtBlock: auction.firstBidAtBlock ?? m.block,
      lastBidAtBlock: m.block,
      lastBidAtTimestamp: m.timestamp,
      lastActivityAtBlock: m.block,
      uniqueBidders: existing ? auction.uniqueBidders : auction.uniqueBidders + ONE_BI,
      activeBidders:
        isActive && !wasActive ? auction.activeBidders + ONE_BI : auction.activeBidders,
    });

    await writeBid(
      ctx, m, auctionId, "SUBMITTED", bidder,
      event.params.tick, event.params.amount, shares, ZERO_BI, ZERO_BI
    );
  }
);

indexer.onEvent(
  { contract: "ContinuousClearingAuction", event: "BidExited", wildcard: true },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const auctionId = m.emitter;

    const auction = await ctx.Auction.get(auctionId);
    if (!auction) return;
    if (await alreadyApplied(ctx, m)) return;

    const bidder = lc(event.params.bidder);
    const bidderId = `${auctionId}-${bidder}`;
    const existing = await ctx.AuctionBidder.get(bidderId);

    const refund = event.params.refund;
    const exitedBidWei = auction.exitedBidWei + refund;
    const rawNet = auction.grossBidWei - exitedBidWei;

    // Clamp, but COUNT the clamp. A non-zero underflowCount across the dataset
    // is the loudest available signal that the unit interpretation is wrong
    // again — the previous version clamped silently and hid exactly that.
    const netBidWei = rawNet > ZERO_BI ? rawNet : ZERO_BI;
    const underflowCount =
      rawNet < ZERO_BI ? auction.underflowCount + ONE_BI : auction.underflowCount;
    const proj = await demandProjection(ctx, netBidWei, auction.grossBidWei);

    const exitedAmount = (existing?.exitedAmount ?? ZERO_BI) + refund;
    const rawBidderNet = (existing?.totalAmount ?? ZERO_BI) - exitedAmount;
    const wasActive = existing?.isActive ?? false;
    const isActive = rawBidderNet > ZERO_BI;

    if (existing) {
      ctx.AuctionBidder.set({
        ...existing,
        exitedAmount,
        netAmount: rawBidderNet > ZERO_BI ? rawBidderNet : ZERO_BI,
        exitCount: existing.exitCount + ONE_BI,
        isActive,
      });
    }

    ctx.Auction.set({
      ...auction,
      exitedBidWei,
      netBidWei,
      underflowCount,
      ...proj,
      exitCount: auction.exitCount + ONE_BI,
      lastActivityAtBlock: m.block,
      activeBidders:
        wasActive && !isActive && auction.activeBidders > ZERO_BI
          ? auction.activeBidders - ONE_BI
          : auction.activeBidders,
    });

    await writeBid(
      ctx, m, auctionId, "EXITED", bidder,
      event.params.tick, event.params.amount, ZERO_BI, refund, ZERO_BI
    );
  }
);

indexer.onEvent(
  { contract: "ContinuousClearingAuction", event: "TokensClaimed", wildcard: true },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const auction = await ctx.Auction.get(m.emitter);
    if (!auction) return;
    if (await alreadyApplied(ctx, m)) return;

    const bidder = lc(event.params.bidder);
    const bidderId = `${m.emitter}-${bidder}`;
    const existing = await ctx.AuctionBidder.get(bidderId);
    if (existing) {
      ctx.AuctionBidder.set({ ...existing, claimCount: existing.claimCount + ONE_BI });
    }

    // amount here is a TOKEN quantity. It is deliberately kept out of every
    // currency aggregate.
    ctx.Auction.set({
      ...auction,
      claimCount: auction.claimCount + ONE_BI,
      totalTokensClaimed: auction.totalTokensClaimed + event.params.amount,
      lastActivityAtBlock: m.block,
    });

    await writeBid(
      ctx, m, m.emitter, "CLAIMED", bidder,
      event.params.tick, event.params.amount, ZERO_BI, ZERO_BI, event.params.amount
    );
  }
);

/** The running price-discovery result — the number a bot actually wants. */
indexer.onEvent(
  {
    contract: "ContinuousClearingAuction",
    event: "ClearingPriceUpdated",
    wildcard: true,
  },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const auction = await ctx.Auction.get(m.emitter);
    if (!auction) return;

    ctx.Auction.set({
      ...auction,
      clearingWord0: event.params.clearingPrice,
      clearingWord1: event.params.clearingTick,
      clearingUpdatedAtBlock: m.block,
      lastActivityAtBlock: m.block,
    });

    recordEvent(
      ctx,
      m,
      "ClearingPriceUpdated",
      auction.token_id,
      auction.token_id,
      `{${jsonStr("auction", auction.id)},${jsonStr(
        "word0",
        event.params.clearingPrice.toString()
      )},${jsonStr("word1", event.params.clearingTick.toString())}}`
    );
  }
);

// ===========================================================================
// PoolManager — pool creation, liquidity, trading
// ===========================================================================

function quoteCurrencyHex(pool: Pool): string {
  return pool.tokenIsCurrency === 0 ? pool.currency1 : pool.currency0;
}

/**
 * Price of one launched token in ETH.
 *
 * Native ETH is address(0), which sorts below every real address, so in an
 * ETH-quoted launch pool the token is always currency1 — but the general case
 * is handled anyway for token/stable and token/WETH pools.
 */
function tokenPriceInEth(
  pool: Pool,
  token: Token,
  sqrtPriceX96: bigint,
  ethPriceUSD: BigDecimal
): BigDecimal {
  const tokenDec = tokenDecimalsOr18(token);
  const quoteHex = quoteCurrencyHex(pool);
  if (!isKnownQuote(quoteHex)) return ZERO_BD;
  const quoteDec = quoteDecimals(quoteHex);

  const quotePerToken =
    pool.tokenIsCurrency === 1
      ? price0Per1(sqrtPriceX96, quoteDec, tokenDec)
      : price1Per0(sqrtPriceX96, tokenDec, quoteDec);

  if (isEthQuote(quoteHex)) return quotePerToken;
  // USD-quoted pool: convert into ETH terms.
  return safeDiv(quotePerToken, ethPriceUSD);
}

function marketCap(token: Token, priceUSD: BigDecimal): BigDecimal {
  if (token.totalSupply === undefined || token.totalSupply === null) {
    return ZERO_BD;
  }
  return toDecimal(token.totalSupply, tokenDecimalsOr18(token)).times(priceUSD);
}

/**
 * Pool creation.
 *
 * ~380k pools have been initialized on this chain, the overwhelming majority
 * unrelated to the launchpad. Rather than write a row for each and filter
 * later, this returns immediately unless one side is a token we already know
 * came out of the launcher — always true by the time this fires, because the
 * launcher's TokenCreated is emitted earlier in the same transaction.
 */
indexer.onEvent(
  { contract: "PoolManager", event: "Initialize" },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const poolId = lc(event.params.id);
    const c0 = lc(event.params.currency0);
    const c1 = lc(event.params.currency1);

    const [t0, t1] = await Promise.all([ctx.Token.get(c0), ctx.Token.get(c1)]);
    if (!t0 && !t1) return;

    // Prefer the side whose counterpart is a recognised quote currency.
    let tokenIsCurrency: number;
    if (t1 && isKnownQuote(c0)) tokenIsCurrency = 1;
    else if (t0 && isKnownQuote(c1)) tokenIsCurrency = 0;
    else if (t1) tokenIsCurrency = 1;
    else tokenIsCurrency = 0;

    const token = tokenIsCurrency === 1 ? t1 : t0;
    if (!token) return;

    const existing = await ctx.Pool.get(poolId);
    const pool: Pool = {
      id: poolId,
      poolId,
      token_id: token.id,
      currency0: c0,
      currency1: c1,
      fee: Number(event.params.fee),
      tickSpacing: Number(event.params.tickSpacing),
      hooks: lc(event.params.hooks),
      isNativeQuote: c0 === ADDRESS_ZERO,
      tokenIsCurrency,
      createdAtBlock: m.block,
      createdAtTimestamp: m.timestamp,
      createdAtTx: m.txHash,
      initialized: true,
      sqrtPriceX96: event.params.sqrtPriceX96,
      tick: Number(event.params.tick),
      liquidity: existing?.liquidity ?? ZERO_BI,
      initialLiquidityToken: existing?.initialLiquidityToken ?? ZERO_BD,
      initialLiquidityQuote: existing?.initialLiquidityQuote ?? ZERO_BD,
      initialLiquidityUSD: existing?.initialLiquidityUSD ?? ZERO_BD,
      volumeETH: existing?.volumeETH ?? ZERO_BD,
      volumeUSD: existing?.volumeUSD ?? ZERO_BD,
      feesUSD: existing?.feesUSD ?? ZERO_BD,
      txCount: existing?.txCount ?? ZERO_BI,
    };
    ctx.Pool.set(pool);

    // Seed the token's launch price — but only from its canonical launch pool.
    //
    // Anyone can initialize a second v4 pool for an already-launched token at an
    // arbitrary price. Without this guard that pool would overwrite priceUSD,
    // marketCapUSD and the ATH for every consumer.
    const launch = await ctx.Launch.get(token.id);
    // Anti-hijack: once a launch has blessed a pool, a later pool for the same
    // token cannot capture it or move the headline price.
    if (launch && launch.pool_id && launch.pool_id !== poolId) return;

    // Link the pool here, not only from strategy events.
    //
    // This is the root fix for 945 of 2072 launches sitting at pool = null
    // while 1505 had traded: `launch.pool_id` was written ONLY by TokenLaunched
    // and Migrated, and Migrated never fired. Initialize sees the real poolId
    // in the same transaction and does not depend on knowing every strategy
    // contract in advance. TOKEN_LAUNCHED/MIGRATED may still override this;
    // INITIALIZE never overrides them.
    if (launch && !launch.pool_id && isKnownQuote(tokenIsCurrency === 1 ? c0 : c1)) {
      ctx.Launch.set(
        touchLaunch({ ...launch, pool_id: poolId, poolSource: "INITIALIZE" }, m)
      );
    }

    const g = await getGlobal(ctx);
    const priceETH = tokenPriceInEth(
      pool,
      token,
      event.params.sqrtPriceX96,
      g.ethPriceUSD
    );
    const priceUSD = priceETH.times(g.ethPriceUSD);

    ctx.Token.set({
      ...token,
      initialPriceETH: priceETH,
      initialPriceUSD: priceUSD,
      priceETH,
      priceUSD,
      athPriceUSD: priceUSD,
      athAtTimestamp: m.timestamp,
      marketCapUSD: marketCap(token, priceUSD),
    });
  }
);

/**
 * Uniswap v4 does not put token amounts in ModifyLiquidity — only a liquidity
 * delta — so the deposited amounts are reconstructed from tick math.
 */
indexer.onEvent(
  { contract: "PoolManager", event: "ModifyLiquidity" },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const poolId = lc(event.params.id);

    const pool = await ctx.Pool.get(poolId);
    if (!pool) return;

    let liquidity = pool.liquidity + event.params.liquidityDelta;
    if (liquidity < ZERO_BI) liquidity = ZERO_BI;

    let initialLiquidityToken = pool.initialLiquidityToken;
    let initialLiquidityQuote = pool.initialLiquidityQuote;
    let initialLiquidityUSD = pool.initialLiquidityUSD;

    // Only the deposit made in the pool's own creation transaction counts as
    // "initial liquidity" — later adds are ordinary LP activity.
    if (
      m.txHash === pool.createdAtTx &&
      event.params.liquidityDelta > ZERO_BI &&
      pool.sqrtPriceX96 > ZERO_BI &&
      pool.token_id
    ) {
      const token = await ctx.Token.get(pool.token_id);
      if (token) {
        const tokenDec = tokenDecimalsOr18(token);
        const quoteHex = quoteCurrencyHex(pool);
        const quoteDec = isKnownQuote(quoteHex) ? quoteDecimals(quoteHex) : 18;
        const dec0 = pool.tokenIsCurrency === 0 ? tokenDec : quoteDec;
        const dec1 = pool.tokenIsCurrency === 0 ? quoteDec : tokenDec;

        const amounts = amountsForLiquidity(
          pool.sqrtPriceX96,
          Number(event.params.tickLower),
          Number(event.params.tickUpper),
          event.params.liquidityDelta
        );
        const a0 = amounts.amount0.div(exponentToBigDecimal(dec0));
        const a1 = amounts.amount1.div(exponentToBigDecimal(dec1));

        const tokenAmt = pool.tokenIsCurrency === 0 ? a0 : a1;
        const quoteAmt = pool.tokenIsCurrency === 0 ? a1 : a0;

        initialLiquidityToken = initialLiquidityToken.plus(tokenAmt);
        initialLiquidityQuote = initialLiquidityQuote.plus(quoteAmt);

        const g = await getGlobal(ctx);
        if (isEthQuote(quoteHex)) {
          initialLiquidityUSD = initialLiquidityQuote.times(g.ethPriceUSD);
        } else if (isUsdQuote(quoteHex)) {
          initialLiquidityUSD = initialLiquidityQuote;
        }
      }
    }

    ctx.Pool.set({
      ...pool,
      liquidity,
      initialLiquidityToken,
      initialLiquidityQuote,
      initialLiquidityUSD,
    });

    // Tradability is a fact about the pool, not about which strategy event
    // happened to fire. Liquidity in an initialized pool means it is buyable.
    if (pool.token_id && pool.initialized && liquidity > ZERO_BI) {
      const l = await ctx.Launch.get(pool.token_id);
      if (l && !l.isTradeable && (!l.pool_id || l.pool_id === pool.id)) {
        ctx.Launch.set(
          touchLaunch(
            {
              ...l,
              isTradeable: true,
              tradeableAtBlock: m.block,
              tradeableAtTimestamp: m.timestamp,
            },
            m
          )
        );
      }
    }
  }
);

/**
 * Trading.
 *
 * ~36M swaps have occurred chain-wide since the first launch. Every one that is
 * not in a launchpad pool costs a single lookup and returns without a write;
 * the reference-pool check runs first so the ETH/USD feed stays live.
 */
indexer.onEvent(
  { contract: "PoolManager", event: "Swap" },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const m = meta(event);
    const poolId = lc(event.params.id);

    if (isRefPool(poolId)) {
      // Reference pools are native ETH (18dp, currency0) / USDG (6dp).
      const candidate = price1Per0(
        event.params.sqrtPriceX96,
        18,
        ETH_USD_REF_STABLE_DECIMALS
      );
      if (candidate.gt(ETH_USD_MIN) && candidate.lt(ETH_USD_MAX)) {
        const g = await getGlobal(ctx);
        const samePool = g.ethPriceRefPool === poolId;
        // A shallower reference pool cannot displace a deeper one, so draining
        // the thin pool does not capture the feed.
        if (samePool || event.params.liquidity >= g.ethPriceRefLiquidity) {
          ctx.GlobalStats.set({
            ...g,
            ethPriceUSD: candidate,
            ethPriceRefLiquidity: event.params.liquidity,
            ethPriceRefPool: poolId,
            ethPriceUpdatedAtBlock: m.block,
          });
        }
      }
    }

    const pool = await ctx.Pool.get(poolId);
    if (!pool || !pool.token_id) return;
    const token = await ctx.Token.get(pool.token_id);
    if (!token) return;

    const launch = await ctx.Launch.get(pool.token_id);
    // Token-level price and volume are only ever sourced from the pool the
    // strategy blessed. A second pool anyone can open for the same token still
    // gets full Pool and Swap rows, but cannot move the headline numbers.
    const isCanonicalPool = !(
      launch &&
      launch.pool_id &&
      launch.pool_id !== poolId
    );

    const g = await getGlobal(ctx);
    const tokenDec = tokenDecimalsOr18(token);
    const quoteHex = quoteCurrencyHex(pool);
    const quoteDec = isKnownQuote(quoteHex) ? quoteDecimals(quoteHex) : 18;

    const tokenAmountRaw =
      pool.tokenIsCurrency === 0 ? event.params.amount0 : event.params.amount1;
    const quoteAmountRaw =
      pool.tokenIsCurrency === 0 ? event.params.amount1 : event.params.amount0;

    // v4 emits the swapper's BalanceDelta: positive means the swapper receives.
    // Receiving the launched token is a buy.
    const isBuy = tokenAmountRaw > ZERO_BI;

    const amountToken = toDecimal(absBigInt(tokenAmountRaw), tokenDec);
    const amountQuote = toDecimal(absBigInt(quoteAmountRaw), quoteDec);

    let amountETH = ZERO_BD;
    let amountUSD = ZERO_BD;
    if (isEthQuote(quoteHex)) {
      amountETH = amountQuote;
      amountUSD = amountETH.times(g.ethPriceUSD);
    } else if (isUsdQuote(quoteHex)) {
      amountUSD = amountQuote;
      amountETH = safeDiv(amountUSD, g.ethPriceUSD);
    }

    const priceETH = tokenPriceInEth(
      pool,
      token,
      event.params.sqrtPriceX96,
      g.ethPriceUSD
    );
    const priceUSD = priceETH.times(g.ethPriceUSD);

    ctx.Pool.set({
      ...pool,
      sqrtPriceX96: event.params.sqrtPriceX96,
      tick: Number(event.params.tick),
      liquidity: event.params.liquidity,
      volumeETH: pool.volumeETH.plus(amountETH),
      volumeUSD: pool.volumeUSD.plus(amountUSD),
      feesUSD: pool.feesUSD.plus(
        amountUSD
          .times(new BigDecimal(event.params.fee.toString()))
          .div(new BigDecimal("1000000"))
      ),
      txCount: pool.txCount + ONE_BI,
    });

    if (isCanonicalPool) {
      const traderId = `${token.id}-${m.origin}`;
      const existingTrader = await ctx.TokenTrader.get(traderId);

      ctx.TokenTrader.set({
        id: traderId,
        token_id: token.id,
        trader: m.origin,
        swapCount: (existingTrader?.swapCount ?? ZERO_BI) + ONE_BI,
        volumeUSD: (existingTrader?.volumeUSD ?? ZERO_BD).plus(amountUSD),
        firstSwapTimestamp: existingTrader?.firstSwapTimestamp ?? m.timestamp,
      });

      ctx.Token.set({
        ...token,
        priceETH,
        priceUSD,
        marketCapUSD: marketCap(token, priceUSD),
        priceMultiple: token.initialPriceUSD.gt(ZERO_BD)
          ? safeDiv(priceUSD, token.initialPriceUSD)
          : token.priceMultiple,
        athPriceUSD: priceUSD.gt(token.athPriceUSD)
          ? priceUSD
          : token.athPriceUSD,
        athAtTimestamp: priceUSD.gt(token.athPriceUSD)
          ? m.timestamp
          : token.athAtTimestamp,
        volumeETH: token.volumeETH.plus(amountETH),
        volumeUSD: token.volumeUSD.plus(amountUSD),
        txCount: token.txCount + ONE_BI,
        buyCount: token.buyCount + (isBuy ? ONE_BI : ZERO_BI),
        sellCount: token.sellCount + (isBuy ? ZERO_BI : ONE_BI),
        uniqueTraders: existingTrader
          ? token.uniqueTraders
          : token.uniqueTraders + ONE_BI,
      });
    }

    // Launch: first-trade markers are the signal a bot polls for.
    if (isCanonicalPool && launch) {
      const firstTrade = !launch.hasTraded;
      // A completed swap is the strongest possible proof of tradability, so it
      // backstops both the Initialize link and the ModifyLiquidity flip.
      const nowTradeable = true;
      ctx.Launch.set(
        touchLaunch(
          {
            ...launch,
            hasTraded: true,
            isTradeable: nowTradeable,
            tradeableAtBlock: launch.tradeableAtBlock ?? m.block,
            tradeableAtTimestamp: launch.tradeableAtTimestamp ?? m.timestamp,
            pool_id: launch.pool_id ?? pool.id,
            poolSource: launch.pool_id ? launch.poolSource : "INITIALIZE",
            firstSwapAtBlock: firstTrade ? m.block : launch.firstSwapAtBlock,
            firstSwapAtTimestamp: firstTrade
              ? m.timestamp
              : launch.firstSwapAtTimestamp,
            blocksToFirstSwap:
              firstTrade && launch.liquidityActiveAtBlock !== undefined
                ? m.block - launch.liquidityActiveAtBlock
                : launch.blocksToFirstSwap,
          },
          m
        )
      );

      const creator = await ctx.Creator.get(launch.creator_id);
      if (creator) {
        ctx.Creator.set({
          ...creator,
          totalVolumeUSD: creator.totalVolumeUSD.plus(amountUSD),
        });
      }
    }

    ctx.Swap.set({
      id: `${m.txHash}-${m.logIndex}`,
      pool_id: pool.id,
      token_id: token.id,
      launch_id: pool.token_id,
      sender: lc(event.params.sender),
      origin: m.origin,
      isBuy,
      amount0: event.params.amount0,
      amount1: event.params.amount1,
      amountQuote,
      amountToken,
      amountETH,
      amountUSD,
      priceETH,
      priceUSD,
      sqrtPriceX96: event.params.sqrtPriceX96,
      tick: Number(event.params.tick),
      liquidity: event.params.liquidity,
      fee: Number(event.params.fee),
      blockNumber: m.block,
      timestamp: m.timestamp,
      transactionHash: m.txHash,
      logIndex: m.logIndex,
    });

    const g2 = await getGlobal(ctx);
    ctx.GlobalStats.set({
      ...g2,
      totalSwaps: g2.totalSwaps + ONE_BI,
      totalVolumeETH: isCanonicalPool
        ? g2.totalVolumeETH.plus(amountETH)
        : g2.totalVolumeETH,
      totalVolumeUSD: isCanonicalPool
        ? g2.totalVolumeUSD.plus(amountUSD)
        : g2.totalVolumeUSD,
    });

    await updateDayData(ctx, m, {
      swap: ONE_BI,
      volumeETH: isCanonicalPool ? amountETH : ZERO_BD,
      volumeUSD: isCanonicalPool ? amountUSD : ZERO_BD,
    });

    if (isCanonicalPool) {
      await updateTokenHourData(
        ctx,
        m,
        token.id,
        priceUSD,
        priceETH,
        amountToken,
        amountETH,
        amountUSD,
        isBuy
      );
    }
  }
);
