import { BigDecimal } from "envio";
import type { Creator, GlobalStats, Launch, Token } from "envio";
import type { Ctx, Meta } from "./context.js";
import { ADDRESS_ZERO, ONE_BI, ZERO_BD, ZERO_BI, lc } from "./constants.js";
import { getTokenMetadata } from "./effects.js";

export const GLOBAL_ID = "1";

export async function getGlobal(ctx: Ctx): Promise<GlobalStats> {
  const existing = await ctx.GlobalStats.get(GLOBAL_ID);
  if (existing) return existing;
  return {
    id: GLOBAL_ID,
    ethPriceUSD: ZERO_BD,
    ethPriceRefLiquidity: ZERO_BI,
    ethPriceRefPool: undefined,
    ethPriceUpdatedAtBlock: ZERO_BI,
    totalLaunches: ZERO_BI,
    totalLaunchesLive: ZERO_BI,
    totalLaunchesAuctioning: ZERO_BI,
    totalAuctions: ZERO_BI,
    totalTokens: ZERO_BI,
    totalCreators: ZERO_BI,
    totalSwaps: ZERO_BI,
    totalVolumeETH: ZERO_BD,
    totalVolumeUSD: ZERO_BD,
  };
}

export async function getOrCreateCreator(
  ctx: Ctx,
  address: string,
  meta: Meta
): Promise<Creator> {
  const id = lc(address);
  const existing = await ctx.Creator.get(id);
  if (existing) return existing;

  const g = await getGlobal(ctx);
  ctx.GlobalStats.set({ ...g, totalCreators: g.totalCreators + ONE_BI });

  // Persist here, not in the caller.
  //
  // This used to return an unsaved object and rely on every call site to save
  // it. handleFactoryTokenCreated never did, so `totalCreators` counted rows
  // that were never written: 307 counted vs 175 actual on a partial backfill.
  // Incrementing a counter and creating its row must be the same act.
  const created: Creator = {
    id,
    address: id,
    launchCount: ZERO_BI,
    liveLaunchCount: ZERO_BI,
    firstLaunchTimestamp: meta.timestamp,
    lastLaunchTimestamp: meta.timestamp,
    totalVolumeUSD: ZERO_BD,
  };
  ctx.Creator.set(created);
  return created;
}

/**
 * Token row, with metadata fetched through the Effect API.
 *
 * The metadata call is deliberately allowed to return all-nulls rather than
 * throw: a token that does not answer name()/symbol() must still be indexed.
 * Discovery is the product; metadata is decoration.
 */
export async function getOrCreateToken(
  ctx: Ctx,
  address: string,
  creatorId: string,
  meta: Meta
): Promise<Token> {
  const id = lc(address);
  const existing = await ctx.Token.get(id);
  if (existing) return existing;

  let name: string | null = null;
  let symbol: string | null = null;
  let decimals: number | null = null;
  let totalSupply: bigint | null = null;

  try {
    const md = await ctx.effect<
      string,
      {
        name: string | null;
        symbol: string | null;
        decimals: number | null;
        totalSupply: bigint | null;
      }
    >(getTokenMetadata, id);
    name = md.name;
    symbol = md.symbol;
    decimals = md.decimals;
    totalSupply = md.totalSupply;
  } catch {
    // RPC down, node pruned the block, token is not an ERC20 — all fine.
    // An un-named launch still beats a stalled indexer.
  }

  // NOTE: totalTokens is deliberately NOT incremented here. The subgraph counts
  // it once in the launcher's TokenCreated handler, so incrementing in both
  // places would make the two indexers disagree on a number that is not
  // actually wrong in either — a false positive on every crosscheck run.
  const createdToken: Token = {
    id,
    address: id,
    name: name ?? undefined,
    symbol: symbol ?? undefined,
    // undefined, never 0. A token that did not answer decimals() must not be
    // treated as an 0-decimal token — that would scale its price by 10^18.
    decimals: decimals ?? undefined,
    totalSupply: totalSupply ?? undefined,
    description: undefined,
    website: undefined,
    image: undefined,
    creator_id: creatorId,
    firstSeenBlock: meta.block,
    firstSeenTimestamp: meta.timestamp,
    priceETH: ZERO_BD,
    priceUSD: ZERO_BD,
    marketCapUSD: ZERO_BD,
    initialPriceETH: ZERO_BD,
    initialPriceUSD: ZERO_BD,
    priceMultiple: ZERO_BD,
    athPriceUSD: ZERO_BD,
    athAtTimestamp: undefined,
    volumeETH: ZERO_BD,
    volumeUSD: ZERO_BD,
    txCount: ZERO_BI,
    buyCount: ZERO_BI,
    sellCount: ZERO_BI,
    uniqueTraders: ZERO_BI,
  };
  // Persist on creation for the same reason as Creator above.
  ctx.Token.set(createdToken);
  return createdToken;
}

/**
 * Decimals to use for math when the token never answered decimals().
 *
 * Mirrors the subgraph's `tokenDecimalsOr18`: an unknown value must fall back
 * to 18, never to 0.
 */
export function tokenDecimalsOr18(token: Token | undefined): number {
  if (!token || token.decimals === undefined || token.decimals === null) {
    return 18;
  }
  return token.decimals;
}

export function touchLaunch(launch: Launch, meta: Meta): Launch {
  return { ...launch, updatedAtBlock: meta.block, updatedAtTimestamp: meta.timestamp };
}

/** Append-only raw log, so any launch can be replayed exactly as it happened. */
export function recordEvent(
  ctx: Ctx,
  meta: Meta,
  eventName: string,
  launchId: string | undefined,
  tokenId: string | undefined,
  jsonArguments: string
): void {
  ctx.LaunchEvent.set({
    id: `${meta.txHash}-${meta.logIndex}`,
    launch_id: launchId,
    token_id: tokenId,
    eventName,
    emitter: meta.emitter,
    jsonArguments,
    blockNumber: meta.block,
    timestamp: meta.timestamp,
    transactionHash: meta.txHash,
    logIndex: meta.logIndex,
  });
}

export function jsonStr(key: string, value: string): string {
  return `${JSON.stringify(key)}:${JSON.stringify(value)}`;
}

export function jsonRaw(key: string, value: string): string {
  return `${JSON.stringify(key)}:${value}`;
}

// ---------------------------------------------------------------------------
// Time series
// ---------------------------------------------------------------------------

export async function updateDayData(
  ctx: Ctx,
  meta: Meta,
  delta: {
    launch?: bigint;
    liveLaunch?: bigint;
    auction?: bigint;
    newCreator?: bigint;
    swap?: bigint;
    volumeETH?: BigDecimal;
    volumeUSD?: BigDecimal;
  }
): Promise<void> {
  const dayIndex = Number(meta.timestamp / 86400n);
  const id = dayIndex.toString();
  const existing = await ctx.LaunchpadDayData.get(id);
  const d = existing ?? {
    id,
    date: dayIndex * 86400,
    launchCount: ZERO_BI,
    liveLaunchCount: ZERO_BI,
    auctionCount: ZERO_BI,
    newCreators: ZERO_BI,
    swapCount: ZERO_BI,
    volumeETH: ZERO_BD,
    volumeUSD: ZERO_BD,
  };
  ctx.LaunchpadDayData.set({
    ...d,
    launchCount: d.launchCount + (delta.launch ?? ZERO_BI),
    liveLaunchCount: d.liveLaunchCount + (delta.liveLaunch ?? ZERO_BI),
    auctionCount: d.auctionCount + (delta.auction ?? ZERO_BI),
    newCreators: d.newCreators + (delta.newCreator ?? ZERO_BI),
    swapCount: d.swapCount + (delta.swap ?? ZERO_BI),
    volumeETH: d.volumeETH.plus(delta.volumeETH ?? ZERO_BD),
    volumeUSD: d.volumeUSD.plus(delta.volumeUSD ?? ZERO_BD),
  });
}

export async function updateTokenHourData(
  ctx: Ctx,
  meta: Meta,
  tokenId: string,
  priceUSD: BigDecimal,
  priceETH: BigDecimal,
  volToken: BigDecimal,
  volETH: BigDecimal,
  volUSD: BigDecimal,
  isBuy: boolean
): Promise<void> {
  const hourIndex = Number(meta.timestamp / 3600n);
  const id = `${tokenId}-${hourIndex}`;
  const existing = await ctx.TokenHourData.get(id);

  if (!existing) {
    ctx.TokenHourData.set({
      id,
      periodStartUnix: hourIndex * 3600,
      token_id: tokenId,
      openUSD: priceUSD,
      highUSD: priceUSD,
      lowUSD: priceUSD,
      closeUSD: priceUSD,
      priceETH,
      volumeToken: volToken,
      volumeETH: volETH,
      volumeUSD: volUSD,
      txCount: ONE_BI,
      buyCount: isBuy ? ONE_BI : ZERO_BI,
      sellCount: isBuy ? ZERO_BI : ONE_BI,
    });
    return;
  }

  ctx.TokenHourData.set({
    ...existing,
    highUSD: priceUSD.gt(existing.highUSD) ? priceUSD : existing.highUSD,
    lowUSD: priceUSD.lt(existing.lowUSD) ? priceUSD : existing.lowUSD,
    closeUSD: priceUSD,
    priceETH,
    volumeToken: existing.volumeToken.plus(volToken),
    volumeETH: existing.volumeETH.plus(volETH),
    volumeUSD: existing.volumeUSD.plus(volUSD),
    txCount: existing.txCount + ONE_BI,
    buyCount: existing.buyCount + (isBuy ? ONE_BI : ZERO_BI),
    sellCount: existing.sellCount + (isBuy ? ZERO_BI : ONE_BI),
  });
}

export { ADDRESS_ZERO };
