/**
 * The canonical domain model. Venue-neutral, I/O-free.
 *
 * Nothing in this file may import a database client, a network client, or a
 * venue adapter. It is the vocabulary every other package agrees on, and it is
 * the reason a hypothesis can run against Uniswap v2 and Uniswap v4 without
 * knowing which one it is looking at.
 */

/** A venue is one (chain, AMM) pair we index. */
export type VenueId = "rh-launchpad" | "rh-v4" | "base-v4" | "base-v3" | "base-v2";

export type VenueKind = "launchpad-v4" | "univ4" | "univ3" | "univ2";

/**
 * Who "creator" means on this venue.
 *
 * This is a required field rather than a comment because the distinction is
 * load-bearing for every replication claim. The launchpad has a first-class
 * creator: the address that pressed the button. A raw AMM does not — anyone can
 * deploy a token and anyone can open a pool for it, and they need not be the
 * same person.
 *
 * Carrying the role in the type means a result cannot be printed without its
 * qualifier, so "creator reputation replicates" can never be claimed when the
 * honest statement is "pool-opener reputation replicates".
 */
export type CreatorRole =
  | "launchpad-caller"
  | "pool-initializer"
  | "pool-deployer"
  | "pair-deployer";

/** An address, always lowercase. Enforced at construction, not by convention. */
export type Address = string & { readonly __brand: "Address" };

export function address(raw: string): Address {
  return raw.toLowerCase() as Address;
}

export interface Token {
  readonly id: Address;
  readonly symbol: string | null;
  readonly decimals: number | null;
  readonly totalSupply: bigint | null;
}

export interface Pool {
  readonly id: string;
  readonly venue: VenueId;
  readonly token0: Address;
  readonly token1: Address;
  readonly feePips: number;
  readonly tickSpacing: number | null;
  readonly creator: Address;
  readonly creatorRole: CreatorRole;
  readonly createdAtBlock: number;
  readonly createdAtTimestamp: number;
}

/**
 * A single trade print.
 *
 * `amount0`/`amount1` are signed from the pool's perspective: negative means
 * the pool paid it out. Concentrated-liquidity venues carry tick state;
 * constant-product venues carry reserves. Exactly one of the two is populated,
 * which is why they are a discriminated union rather than a bag of nullables.
 */
export type PoolState =
  | {
      readonly kind: "concentrated";
      readonly sqrtPriceX96: bigint;
      readonly tick: number;
      readonly liquidity: bigint;
    }
  | {
      readonly kind: "constant-product";
      readonly reserve0: bigint;
      readonly reserve1: bigint;
    };

export interface Swap {
  readonly id: string;
  readonly poolId: string;
  readonly origin: Address;
  readonly amount0: bigint;
  readonly amount1: bigint;
  readonly state: PoolState;
  readonly blockNumber: number;
  readonly timestamp: number;
  readonly logIndex: number;
  readonly gas: GasCost;
}

/**
 * What the transaction actually cost.
 *
 * `l1Fee` is not optional decoration. Base is an optimistic rollup: L2
 * execution gas is nearly free and the L1 data-availability fee is usually the
 * dominant cost of a swap. A cost model that charges only `gasUsed *
 * effectiveGasPrice` understates the true cost of every Base trade and makes
 * every Base strategy look more profitable than it is.
 */
export interface GasCost {
  readonly gasUsed: bigint;
  readonly effectiveGasPrice: bigint;
  /** L1 data-availability fee in wei. Zero on an L1, dominant on Base. */
  readonly l1Fee: bigint;
}

export function totalGasWei(g: GasCost): bigint {
  return g.gasUsed * g.effectiveGasPrice + g.l1Fee;
}

/**
 * Market state as of a specific block, and never later.
 *
 * `observedAtBlock` is mandatory. A feature computed at block N that contains
 * information from N+1 is the single easiest way to invent an edge that does
 * not exist, so the as-of boundary travels with the data rather than living in
 * a comment above the query that produced it.
 */
export interface Observation<T> {
  readonly value: T;
  readonly observedAtBlock: number;
  readonly observedAtTimestamp: number;
}

/** Result of simulating a fill against real pool state. */
export interface Fill {
  readonly filled: boolean;
  readonly tokensOut: number;
  readonly avgPrice: number;
  readonly impactBps: number;
  readonly feeBps: number;
  /** Why a fill was refused. Never silently dropped. */
  readonly refusal: RefusalReason | null;
}

export type RefusalReason =
  | "insufficient-liquidity"
  | "outside-tick-range"
  | "no-quote-asset"
  | "censored-horizon"
  | "stale-quote"
  | "no-price-path";

/** The capital ladder every strategy is evaluated across. */
export const SIZE_LADDER_USD = [1, 5, 10, 25, 50, 100, 250, 500, 1000] as const;
export type LadderSize = (typeof SIZE_LADDER_USD)[number];

/**
 * Provenance for any research output.
 *
 * A result that cannot name all three is not reproducible, and CI rejects it.
 */
export interface ResultProvenance {
  readonly datasetVersion: string;
  readonly codeVersion: string;
  readonly ceilingBlock: number;
}
