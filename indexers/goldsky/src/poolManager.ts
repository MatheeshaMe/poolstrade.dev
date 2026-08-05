import { BigDecimal, BigInt } from "@graphprotocol/graph-ts";
import {
  Initialize,
  ModifyLiquidity,
  Swap as SwapEvent,
} from "../generated/PoolManager/PoolManager";
import {
  Creator,
  Launch,
  Pool,
  Swap,
  Token,
  TokenHourData,
  TokenTrader,
} from "../generated/schema";
import {
  ADDRESS_ZERO,
  ONE_BI,
  ZERO_BD,
  ZERO_BI,
  isEthQuote,
  isKnownQuote,
  isRefPool,
  isUsdQuote,
  quoteDecimals,
} from "./constants";
import { tokenDecimalsOr18 } from "./entities";
import {
  amountsForLiquidity,
  price0Per1,
  price1Per0,
  updateEthPriceFromRefPool,
} from "./pricing";
import { absBI, getDayData, getGlobal, safeDiv, toDecimal } from "./utils";

/**
 * Pool creation.
 *
 * Roughly 380k pools have been initialized on this chain, the overwhelming
 * majority unrelated to the launchpad. Rather than write a row for each and
 * filter later, this returns immediately unless one side of the pair is a token
 * we already know came out of the launcher — which is always true by the time
 * this fires, because the launcher's TokenCreated is emitted earlier in the
 * same transaction (log index 2 vs 5 in a typical launch).
 */
export function handleInitialize(event: Initialize): void {
  let poolIdHex = event.params.id.toHexString();
  let c0 = event.params.currency0.toHexString();
  let c1 = event.params.currency1.toHexString();

  let t0 = Token.load(c0);
  let t1 = Token.load(c1);
  if (t0 == null && t1 == null) return;

  // Decide which side is the launched token. Prefer the side whose counterpart
  // is a recognised quote currency; fall back to whichever side we know.
  let tokenIsCurrency = 1;
  if (t1 != null && isKnownQuote(c0)) tokenIsCurrency = 1;
  else if (t0 != null && isKnownQuote(c1)) tokenIsCurrency = 0;
  else if (t1 != null) tokenIsCurrency = 1;
  else tokenIsCurrency = 0;

  let token = tokenIsCurrency == 1 ? t1 : t0;
  if (token == null) return;

  let pool = Pool.load(poolIdHex);
  if (pool == null) {
    pool = new Pool(poolIdHex);
    pool.poolId = event.params.id;
    pool.volumeETH = ZERO_BD;
    pool.volumeUSD = ZERO_BD;
    pool.feesUSD = ZERO_BD;
    pool.txCount = ZERO_BI;
    pool.liquidity = ZERO_BI;
    pool.initialLiquidityToken = ZERO_BD;
    pool.initialLiquidityQuote = ZERO_BD;
    pool.initialLiquidityUSD = ZERO_BD;
  }
  pool.currency0 = event.params.currency0;
  pool.currency1 = event.params.currency1;
  pool.fee = event.params.fee;
  pool.tickSpacing = event.params.tickSpacing;
  pool.hooks = event.params.hooks;
  pool.isNativeQuote = c0 == ADDRESS_ZERO;
  pool.tokenIsCurrency = tokenIsCurrency;
  pool.token = token.id;
  pool.createdAtBlock = event.block.number;
  pool.createdAtTimestamp = event.block.timestamp;
  pool.createdAtTx = event.transaction.hash;
  pool.initialized = true;
  pool.sqrtPriceX96 = event.params.sqrtPriceX96;
  pool.tick = event.params.tick;
  pool.save();

  // Seed the token's launch price — but only from its canonical launch pool.
  //
  // Anyone can initialize a second v4 pool for an already-launched token at an
  // arbitrary price. Without this guard that pool would overwrite priceUSD,
  // marketCapUSD and the ATH for every consumer of this subgraph. The launch
  // pool is whichever one the strategy blesses via TokenLaunched/Migrated; that
  // fires later in this same transaction, so `pool == null` here is exactly the
  // "no launch pool yet" case.
  let launch = Launch.load(token.id);
  if (launch != null && launch.pool !== null && launch.pool! != poolIdHex) {
    return;
  }

  // Link the pool here, not only from strategy events.
  //
  // Root fix for 945 of 2072 launches sitting at pool = null while 1505 had
  // traded: `launch.pool` was written ONLY by TokenLaunched and Migrated, and
  // Migrated never fired (wrong topic0). Initialize sees the real poolId in the
  // same transaction and needs no knowledge of the strategy contract.
  // TokenLaunched/Migrated may still override this; INITIALIZE never overrides
  // them, because this branch only runs when `pool` is still null.
  if (launch != null && launch.pool === null) {
    let l = launch as Launch;
    l.pool = poolIdHex;
    l.poolSource = "INITIALIZE";
    l.updatedAtBlock = event.block.number;
    l.updatedAtTimestamp = event.block.timestamp;
    l.save();
  }

  let g = getGlobal();
  let priceETH = tokenPriceInEth(
    pool as Pool,
    token as Token,
    event.params.sqrtPriceX96,
    g.ethPriceUSD
  );
  let priceUSD = priceETH.times(g.ethPriceUSD);
  token.initialPriceETH = priceETH;
  token.initialPriceUSD = priceUSD;
  token.priceETH = priceETH;
  token.priceUSD = priceUSD;
  token.athPriceUSD = priceUSD;
  token.athAtTimestamp = event.block.timestamp;
  token.marketCapUSD = marketCap(token as Token, priceUSD);
  token.save();
}

/**
 * Uniswap v4 does not put token amounts in ModifyLiquidity — only a liquidity
 * delta — so the deposited amounts are reconstructed from tick math. Validated
 * against the UNICORN launch, which reconstructs to exactly 1e9 tokens and 0 ETH.
 */
export function handleModifyLiquidity(event: ModifyLiquidity): void {
  let pool = Pool.load(event.params.id.toHexString());
  if (pool == null) return;

  pool.liquidity = pool.liquidity.plus(event.params.liquidityDelta);
  if (pool.liquidity.lt(ZERO_BI)) pool.liquidity = ZERO_BI;

  // Only the deposit made in the pool's own creation transaction counts as
  // "initial liquidity" — later adds are ordinary LP activity.
  if (
    event.transaction.hash == pool.createdAtTx &&
    event.params.liquidityDelta.gt(ZERO_BI) &&
    pool.sqrtPriceX96.gt(ZERO_BI)
  ) {
    let tokenId = pool.token;
    if (tokenId !== null) {
      let token = Token.load(tokenId!);
      if (token != null) {
        let tokenDec = tokenDecimalsOr18(token as Token);
        let quoteHex = quoteCurrencyHex(pool as Pool);
        let quoteDec = isKnownQuote(quoteHex) ? quoteDecimals(quoteHex) : 18;
        let dec0 = pool.tokenIsCurrency == 0 ? tokenDec : quoteDec;
        let dec1 = pool.tokenIsCurrency == 0 ? quoteDec : tokenDec;

        let amounts = amountsForLiquidity(
          pool.sqrtPriceX96,
          event.params.tickLower,
          event.params.tickUpper,
          event.params.liquidityDelta
        );
        let a0 = amounts.amount0.div(pow10(dec0));
        let a1 = amounts.amount1.div(pow10(dec1));

        let tokenAmt = pool.tokenIsCurrency == 0 ? a0 : a1;
        let quoteAmt = pool.tokenIsCurrency == 0 ? a1 : a0;

        pool.initialLiquidityToken = pool.initialLiquidityToken.plus(tokenAmt);
        pool.initialLiquidityQuote = pool.initialLiquidityQuote.plus(quoteAmt);

        let g = getGlobal();
        if (isEthQuote(quoteHex)) {
          pool.initialLiquidityUSD = pool.initialLiquidityQuote.times(
            g.ethPriceUSD
          );
        } else if (isUsdQuote(quoteHex)) {
          pool.initialLiquidityUSD = pool.initialLiquidityQuote;
        }
      }
    }
  }
  // Tradability is a fact about the pool, not about which strategy event fired.
  if (
    pool.token !== null &&
    pool.initialized &&
    pool.liquidity.gt(ZERO_BI)
  ) {
    let l2 = Launch.load(pool.token!);
    if (l2 != null && !l2.isTradeable) {
      let ll = l2 as Launch;
      ll.isTradeable = true;
      ll.tradeableAtBlock = event.block.number;
      ll.tradeableAtTimestamp = event.block.timestamp;
      ll.updatedAtBlock = event.block.number;
      ll.updatedAtTimestamp = event.block.timestamp;
      ll.save();
    }
  }

  pool.save();
}

/**
 * Trading.
 *
 * ~36M swaps have occurred chain-wide since the first launch. Every one that is
 * not in a launchpad pool costs a single store lookup and returns without a
 * write; the reference-pool check runs first so the ETH/USD feed stays live.
 */
export function handleSwap(event: SwapEvent): void {
  let poolIdHex = event.params.id.toHexString();

  if (isRefPool(poolIdHex)) {
    updateEthPriceFromRefPool(
      poolIdHex,
      event.params.sqrtPriceX96,
      event.params.liquidity,
      event.block.number
    );
  }

  let pool = Pool.load(poolIdHex);
  if (pool == null) return;
  let tokenId = pool.token;
  if (tokenId === null) return;
  let token = Token.load(tokenId!);
  if (token == null) return;

  let launch = Launch.load(tokenId!);
  // Token-level price and volume are only ever sourced from the pool the
  // strategy blessed. A second pool anyone can open for the same token still
  // gets full Pool and Swap rows, but cannot move the headline numbers.
  let isCanonicalPool = true;
  if (launch != null) {
    let blessed = (launch as Launch).pool;
    if (blessed !== null && blessed! != poolIdHex) isCanonicalPool = false;
  }

  let g = getGlobal();
  let tokenDec = tokenDecimalsOr18(token as Token);
  let quoteHex = quoteCurrencyHex(pool as Pool);
  let quoteDec = isKnownQuote(quoteHex) ? quoteDecimals(quoteHex) : 18;

  let tokenAmountRaw =
    pool.tokenIsCurrency == 0 ? event.params.amount0 : event.params.amount1;
  let quoteAmountRaw =
    pool.tokenIsCurrency == 0 ? event.params.amount1 : event.params.amount0;

  // v4 emits the swapper's BalanceDelta: positive means the swapper receives.
  // Receiving the launched token is a buy.
  let isBuy = tokenAmountRaw.gt(ZERO_BI);

  let amountToken = toDecimal(absBI(tokenAmountRaw), tokenDec);
  let amountQuote = toDecimal(absBI(quoteAmountRaw), quoteDec);

  let amountETH = ZERO_BD;
  let amountUSD = ZERO_BD;
  if (isEthQuote(quoteHex)) {
    amountETH = amountQuote;
    amountUSD = amountETH.times(g.ethPriceUSD);
  } else if (isUsdQuote(quoteHex)) {
    amountUSD = amountQuote;
    amountETH = safeDiv(amountUSD, g.ethPriceUSD);
  }

  let priceETH = tokenPriceInEth(
    pool as Pool,
    token as Token,
    event.params.sqrtPriceX96,
    g.ethPriceUSD
  );
  let priceUSD = priceETH.times(g.ethPriceUSD);

  pool.sqrtPriceX96 = event.params.sqrtPriceX96;
  pool.tick = event.params.tick;
  pool.liquidity = event.params.liquidity;
  pool.volumeETH = pool.volumeETH.plus(amountETH);
  pool.volumeUSD = pool.volumeUSD.plus(amountUSD);
  pool.feesUSD = pool.feesUSD.plus(
    amountUSD.times(BigDecimal.fromString(event.params.fee.toString())).div(
      BigDecimal.fromString("1000000")
    )
  );
  pool.txCount = pool.txCount.plus(ONE_BI);
  pool.save();

  let origin = event.transaction.from;

  if (isCanonicalPool) {
    token.priceETH = priceETH;
    token.priceUSD = priceUSD;
    token.marketCapUSD = marketCap(token as Token, priceUSD);
    if (token.initialPriceUSD.gt(ZERO_BD)) {
      token.priceMultiple = safeDiv(priceUSD, token.initialPriceUSD);
    }
    if (priceUSD.gt(token.athPriceUSD)) {
      token.athPriceUSD = priceUSD;
      token.athAtTimestamp = event.block.timestamp;
    }
    token.volumeETH = token.volumeETH.plus(amountETH);
    token.volumeUSD = token.volumeUSD.plus(amountUSD);
    token.txCount = token.txCount.plus(ONE_BI);
    if (isBuy) token.buyCount = token.buyCount.plus(ONE_BI);
    else token.sellCount = token.sellCount.plus(ONE_BI);

    // Unique traders
    let traderId = token.id + "-" + origin.toHexString();
    let trader = TokenTrader.load(traderId);
    if (trader == null) {
      trader = new TokenTrader(traderId);
      trader.token = token.id;
      trader.trader = origin;
      trader.swapCount = ZERO_BI;
      trader.volumeUSD = ZERO_BD;
      trader.firstSwapTimestamp = event.block.timestamp;
      token.uniqueTraders = token.uniqueTraders.plus(ONE_BI);
    }
    trader.swapCount = trader.swapCount.plus(ONE_BI);
    trader.volumeUSD = trader.volumeUSD.plus(amountUSD);
    trader.save();
    token.save();
  }

  // Launch: first-trade markers are the signal a bot polls for.
  if (isCanonicalPool && launch != null) {
    let l = launch as Launch;
    // A completed swap is the strongest proof of tradability; it backstops both
    // the Initialize link and the ModifyLiquidity flip.
    if (!l.isTradeable) {
      l.isTradeable = true;
      l.tradeableAtBlock = event.block.number;
      l.tradeableAtTimestamp = event.block.timestamp;
    }
    if (l.pool === null) {
      l.pool = pool.id;
      l.poolSource = "INITIALIZE";
    }
    if (!l.hasTraded) {
      l.hasTraded = true;
      l.firstSwapAtBlock = event.block.number;
      l.firstSwapAtTimestamp = event.block.timestamp;
      let liveAt = l.liquidityActiveAtBlock;
      if (liveAt !== null) {
        l.blocksToFirstSwap = event.block.number.minus(liveAt!);
      }
    }
    l.updatedAtBlock = event.block.number;
    l.updatedAtTimestamp = event.block.timestamp;
    l.save();

    let creator = Creator.load(l.creator);
    if (creator != null) {
      creator.totalVolumeUSD = creator.totalVolumeUSD.plus(amountUSD);
      creator.save();
    }
  }

  let swap = new Swap(
    event.transaction.hash.toHexString() + "-" + event.logIndex.toString()
  );
  swap.pool = pool.id;
  swap.token = token.id;
  swap.launch = tokenId!;
  swap.sender = event.params.sender;
  swap.origin = origin;
  swap.isBuy = isBuy;
  swap.amount0 = event.params.amount0;
  swap.amount1 = event.params.amount1;
  swap.amountQuote = amountQuote;
  swap.amountToken = amountToken;
  swap.amountETH = amountETH;
  swap.amountUSD = amountUSD;
  swap.priceETH = priceETH;
  swap.priceUSD = priceUSD;
  swap.sqrtPriceX96 = event.params.sqrtPriceX96;
  swap.tick = event.params.tick;
  swap.liquidity = event.params.liquidity;
  swap.fee = event.params.fee;
  swap.blockNumber = event.block.number;
  swap.timestamp = event.block.timestamp;
  swap.transactionHash = event.transaction.hash;
  swap.logIndex = event.logIndex;
  swap.save();

  g.totalSwaps = g.totalSwaps.plus(ONE_BI);
  if (isCanonicalPool) {
    g.totalVolumeETH = g.totalVolumeETH.plus(amountETH);
    g.totalVolumeUSD = g.totalVolumeUSD.plus(amountUSD);
  }
  g.save();

  let day = getDayData(event.block.timestamp);
  day.swapCount = day.swapCount.plus(ONE_BI);
  if (isCanonicalPool) {
    day.volumeETH = day.volumeETH.plus(amountETH);
    day.volumeUSD = day.volumeUSD.plus(amountUSD);
  }
  day.save();

  if (isCanonicalPool) {
    updateTokenHourData(
      token as Token,
      event.block.timestamp,
      priceUSD,
      amountToken,
      amountETH,
      amountUSD,
      isBuy
    );
  }
}

// ---------------------------------------------------------------------------

function quoteCurrencyHex(pool: Pool): string {
  return pool.tokenIsCurrency == 0
    ? pool.currency1.toHexString()
    : pool.currency0.toHexString();
}

function pow10(decimals: i32): BigDecimal {
  let bd = BigDecimal.fromString("1");
  for (let i = 0; i < decimals; i++) bd = bd.times(BigDecimal.fromString("10"));
  return bd;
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
  sqrtPriceX96: BigInt,
  ethPriceUSD: BigDecimal
): BigDecimal {
  let tokenDec = tokenDecimalsOr18(token);
  let quoteHex = quoteCurrencyHex(pool);
  if (!isKnownQuote(quoteHex)) return ZERO_BD;
  let quoteDec = quoteDecimals(quoteHex);

  let quotePerToken: BigDecimal;
  if (pool.tokenIsCurrency == 1) {
    // token is currency1, quote is currency0
    quotePerToken = price0Per1(sqrtPriceX96, quoteDec, tokenDec);
  } else {
    // token is currency0, quote is currency1
    quotePerToken = price1Per0(sqrtPriceX96, tokenDec, quoteDec);
  }

  if (isEthQuote(quoteHex)) return quotePerToken;
  // USD-quoted pool: convert into ETH terms.
  return safeDiv(quotePerToken, ethPriceUSD);
}

function marketCap(token: Token, priceUSD: BigDecimal): BigDecimal {
  let supply = token.totalSupply;
  if (supply === null) return ZERO_BD;
  return toDecimal(supply!, tokenDecimalsOr18(token)).times(priceUSD);
}

function updateTokenHourData(
  token: Token,
  timestamp: BigInt,
  priceUSD: BigDecimal,
  amountToken: BigDecimal,
  amountETH: BigDecimal,
  amountUSD: BigDecimal,
  isBuy: boolean
): void {
  let hourIndex = timestamp.toI32() / 3600;
  let id = token.id + "-" + hourIndex.toString();
  let h = TokenHourData.load(id);
  if (h == null) {
    h = new TokenHourData(id);
    h.periodStartUnix = hourIndex * 3600;
    h.token = token.id;
    h.openUSD = priceUSD;
    h.highUSD = priceUSD;
    h.lowUSD = priceUSD;
    h.volumeToken = ZERO_BD;
    h.volumeETH = ZERO_BD;
    h.volumeUSD = ZERO_BD;
    h.txCount = ZERO_BI;
    h.buyCount = ZERO_BI;
    h.sellCount = ZERO_BI;
  }
  if (priceUSD.gt(h.highUSD)) h.highUSD = priceUSD;
  if (priceUSD.lt(h.lowUSD)) h.lowUSD = priceUSD;
  h.closeUSD = priceUSD;
  h.priceETH = token.priceETH;
  h.volumeToken = h.volumeToken.plus(amountToken);
  h.volumeETH = h.volumeETH.plus(amountETH);
  h.volumeUSD = h.volumeUSD.plus(amountUSD);
  h.txCount = h.txCount.plus(ONE_BI);
  if (isBuy) h.buyCount = h.buyCount.plus(ONE_BI);
  else h.sellCount = h.sellCount.plus(ONE_BI);
  h.save();
}
