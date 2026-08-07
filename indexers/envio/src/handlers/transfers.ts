import { indexer } from "envio";
import type { Ctx } from "../context.js";
import {
  ADDRESS_ZERO,
  LIQUIDITY_LAUNCHER,
  POOL_MANAGER,
  POSITION_MANAGER,
  ZERO_BD,
  lc,
} from "../constants.js";
import { toDecimal } from "../pricing.js";
import { tokenDecimalsOr18 } from "../entities.js";

/**
 * ERC-20 Transfer -> the funding graph.
 *
 * Swaps tell you what a wallet did in public. Transfers tell you who put the
 * bag there, and on a launchpad that distinction is the whole product: a wallet
 * that bought its position on the open market and one that was handed 4% of
 * supply by the creator ten blocks before the token first traded look identical
 * in swap data, and could not be less alike.
 *
 * This is also what finally answers the `no basis` badge the dashboard already
 * shows. That badge fires when a wallet sold more units than it bought in
 * indexed pools, and today the UI can only shrug — "airdrop, auction, or
 * transfer". These rows name the sender.
 *
 * ---------------------------------------------------------------------------
 * Why wildcard and not dynamic contract registration
 *
 * Same reason TokenLaunched is wildcard, and it is not a style preference. A
 * launchpad token's initial distribution is emitted in the SAME TRANSACTION as
 * its creation. Registering the token when TokenCreated fires and indexing from
 * there loses every log emitted earlier in that transaction — which is exactly
 * the set of allocations worth having. Wildcard matching is the only
 * construction that stays atomic.
 *
 * The cost is that this handler is invoked for every ERC-20 Transfer on the
 * chain. The first thing it does is drop anything that is not a token we
 * already know about, so the write path stays proportional to launchpad
 * activity rather than to chain activity.
 * ---------------------------------------------------------------------------
 */

/** Burn sinks. 0xdead is convention, not consensus, but it is universal. */
const DEAD = "0x000000000000000000000000000000000000dead";

/**
 * Addresses whose transfers are protocol plumbing rather than a funding
 * relationship. v4 holds all liquidity in the PoolManager singleton, so every
 * swap's token leg moves to or from that one address.
 */
const PROTOCOL = new Set([
  POOL_MANAGER,
  POSITION_MANAGER,
  LIQUIDITY_LAUNCHER,
]);

indexer.onEvent(
  { contract: "ERC20", event: "Transfer", wildcard: true },
  async ({ event, context }) => {
    const ctx = context as unknown as Ctx;
    const tokenId = lc(event.srcAddress);

    // The filter that makes wildcard affordable. One indexed lookup, and for
    // the overwhelming majority of logs on the chain that is the entire cost.
    const token = await ctx.Token.get(tokenId);
    if (!token) return;

    const from = lc(event.params.from);
    const to = lc(event.params.to);
    const value = event.params.value;

    // A zero-value transfer is an approval-adjacent no-op or a spam ping. It
    // carries no allocation and would only dilute the edge weights.
    if (value === 0n) return;

    const kind =
      from === ADDRESS_ZERO
        ? "MINT"
        : to === ADDRESS_ZERO || to === DEAD
          ? "BURN"
          : "MOVE";

    const decimals = tokenDecimalsOr18(token);
    const amount = toDecimal(value, decimals);

    // Priced at the token's mark *now*, which is honestly zero before it has
    // ever traded. That is why supplyShare exists — see below.
    const valueUSD = amount.times(token.priceUSD ?? ZERO_BD);

    // The metric that actually means something for an allocation. Before a
    // token trades its USD price is zero, so "received 4.2% of supply" is the
    // only statement about size that survives.
    const supply = token.totalSupply ?? 0n;
    const supplyShare =
      supply > 0n
        ? amount.div(toDecimal(supply, decimals))
        : ZERO_BD;

    // Read BEFORE anything in this transaction can have updated the token:
    // once the first swap lands, txCount is non-zero forever, so this is a
    // one-way latch and it marks precisely the pre-market window.
    const preTrade = (token.txCount ?? 0n) === 0n;

    // `creator_id` is the tx.from of the launch, which is the human. Comparing
    // against it is what separates "the creator seeded this wallet" from two
    // strangers trading.
    const creator = token.creator_id;
    const fromCreator = creator !== undefined && from === lc(creator);

    // Protocol-routed flow is trading or distribution plumbing, not funding.
    //
    // There is no per-pool contract to check against: this is Uniswap v4, where
    // every pool lives inside the PoolManager singleton and `Pool.id` is a
    // bytes32 poolId, not an address. Looking an address up in the Pool table
    // would therefore never match — it has to be the singleton set.
    const counterpartyIsPool =
      PROTOCOL.has(from) || PROTOCOL.has(to);

    ctx.TokenTransfer.set({
      id: `${lc(event.transaction.hash)}-${event.logIndex}`,
      token_id: tokenId,
      from,
      to,
      kind,
      value,
      amount,
      valueUSD,
      supplyShare,
      preTrade,
      fromCreator,
      counterpartyIsPool,
      blockNumber: BigInt(event.block.number),
      timestamp: BigInt(event.block.timestamp),
      transactionHash: lc(event.transaction.hash),
      logIndex: BigInt(event.logIndex),
    });
  },
);
