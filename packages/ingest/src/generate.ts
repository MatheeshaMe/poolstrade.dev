/**
 * Venue indexer generation.
 *
 * Typed replacement for `tools/venue.mjs`. One generator, one schema shape, N
 * venues — the launchpad included, rather than exempted.
 *
 * ---------------------------------------------------------------------------
 * Why the schema below is bigger than the one it replaces
 *
 * The previous generated schema was `Pool` + `Swap` and nothing else. That can
 * answer a rank-based question ("does reputation sort winners from losers?")
 * because AUC is invariant to monotone rescaling, and it cannot answer the
 * question this project exists to answer: *is there an edge after fees, gas,
 * slippage and capacity?* You cannot compute a net return in dollars from a
 * tape denominated in an unknown-decimal token with no price feed.
 *
 * Two additions close most of that gap here, and a third lives outside:
 *
 *   Swap.gas       gasUsed, effectiveGasPrice AND l1Fee. Base is a rollup: L2
 *                  execution gas is nearly free and the L1 data-availability
 *                  fee dominates. Charging only gasUsed*gasPrice understates
 *                  every Base trade.
 *   LiquidityEvent the tick map. Without it the fill simulator must refuse any
 *                  trade leaving the active tick range — which at $1,000
 *                  measured as 362 of 381 otherwise-fillable launches reported
 *                  as capacity limits.
 *
 * Token decimals are NOT here. They were, via a cached eth_call effect, and it
 * failed twice over: Envio's effect-cache bookkeeping is not schema-isolated
 * (base-v4 startup queried base_v2's cache table and died), and public Base RPC
 * returned decimals for 4 of 690 tokens. Metadata is an immutable per-token
 * fact shared across v2/v3/v4, so it belongs in one table filled by one
 * resumable pass — not fetched three times inside the hot indexing path.
 *
 * Envio rebuilds every table it owns when an entity is added, so there is no
 * cheap ALTER later. This is the one moment where getting the schema right is
 * free.
 * ---------------------------------------------------------------------------
 */

import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MANAGED, venue, type VenueConfig } from "@platform/domain/venues.js";
import type { VenueKind } from "@platform/domain/types.js";

export interface GenerateOptions {
  readonly root: string;
  readonly outDir: string;
  readonly apiToken: string;
}

/** Event signatures per AMM family. Deliberately minimal. */
const EVENTS: Record<
  VenueKind,
  {
    contract: string;
    events: readonly string[];
    dynamic?: { contract: string; events: readonly string[] };
  }
> = {
  "launchpad-v4": {
    contract: "PoolManager",
    events: [
      'event: "Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)"',
      'event: "Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)"',
      'event: "ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)"',
    ],
  },
  univ4: {
    contract: "PoolManager",
    events: [
      'event: "Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)"',
      'event: "Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)"',
      'event: "ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)"',
    ],
  },
  univ3: {
    contract: "UniswapV3Factory",
    events: [
      'event: "PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)"',
    ],
    dynamic: {
      contract: "UniswapV3Pool",
      events: [
        'event: "Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)"',
        'event: "Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)"',
        'event: "Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)"',
      ],
    },
  },
  univ2: {
    contract: "UniswapV2Factory",
    events: ['event: "PairCreated(address indexed token0, address indexed token1, address pair, uint256)"'],
    dynamic: {
      contract: "UniswapV2Pair",
      events: [
        'event: "Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)"',
        'event: "Sync(uint112 reserve0, uint112 reserve1)"',
      ],
    },
  },
};

const isConcentrated = (k: VenueKind): boolean => k !== "univ2";

function schemaFor(kind: VenueKind): string {
  const priceFields = isConcentrated(kind)
    ? `
  sqrtPriceX96: BigInt!
  tick: Int!
  liquidity: BigInt!`
    : `
  reserve0: BigInt!
  reserve1: BigInt!`;

  const liquidityEntity = isConcentrated(kind)
    ? `
"""
Tick-level liquidity changes. Without these the fill simulator cannot know what
sits outside the active range and must refuse every trade that would cross it.
"""
type LiquidityEvent {
  id: ID!
  pool_id: String! @index
  tickLower: Int!
  tickUpper: Int!
  liquidityDelta: BigInt!
  blockNumber: BigInt! @index
  timestamp: BigInt!
  logIndex: Int!
}
`
    : "";

  return `# GENERATED by packages/ingest — edit the generator, not this file.
#
# NO Token entity here, deliberately. Envio's cached-effect bookkeeping is not
# schema-isolated: with several venues in one database, base-v4 startup queries
# "base_v2"."envio_effect_getTokenMetadata" and dies. Reproduced, not theorised.
#
# Metadata also does not belong per-venue. The same Base token trades on v2, v3
# and v4, so fetching it three times is three times the RPC for one immutable
# fact. Decimals live in the shared "token_metadata" table, filled by a separate
# resumable pass, and joined at read time.

type Pool {
  id: ID!
  token0: String! @index
  token1: String! @index
  feePips: Int!
  tickSpacing: Int
  """
  Pool opener. See creatorRole in packages/domain/venues.ts: on a raw AMM this
  is an ANALOGY for the launchpad's creator, not the same entity.
  """
  creator: String! @index
  createdAtBlock: BigInt! @index
  createdAtTimestamp: BigInt!
  """Which side is the quote asset: 0, 1, or null when neither is known money."""
  quoteSide: Int
  swapCount: BigInt!
}

type Swap {
  id: ID!
  pool_id: String! @index
  origin: String! @index
  txHash: String!
  amount0: BigInt!
  amount1: BigInt!${priceFields}
  """
  Execution cost. l1Fee is NOT decoration: on an optimistic rollup the L1
  data-availability fee usually exceeds L2 execution gas, and omitting it
  makes every strategy on this venue look more profitable than it is.
  """
  gasUsed: BigInt!
  effectiveGasPrice: BigInt!
  l1Fee: BigInt!
  blockNumber: BigInt! @index
  timestamp: BigInt! @index
  logIndex: Int!
}
${liquidityEntity}`;
}

function configFor(v: VenueConfig): string {
  const fam = EVENTS[v.kind];
  const dynamic = fam.dynamic
    ? `
  - name: ${fam.dynamic.contract}
    events:
${fam.dynamic.events.map((e) => `      - ${e}`).join("\n")}`
    : "";

  return `# GENERATED by packages/ingest — edit the generator, not this file.
#
# ${v.note}
name: ${v.id}
description: ${v.kind} on chain ${v.chainId}
schema: ./schema.graphql
handlers: src/handlers

# gasUsed/effectiveGasPrice/l1Fee are required for a real cost model. "from" is
# the trade's origin, which HyperSync returns inline with the log.
field_selection:
  transaction_fields:
    - hash
    - from
    - gasUsed
    - effectiveGasPrice
    - l1Fee

contracts:
  - name: ${fam.contract}
    events:
${fam.events.map((e) => `      - ${e}`).join("\n")}${dynamic}

chains:
  - id: ${v.chainId}${
    v.hypersyncUrl
      ? `
    hypersync_config:
      url: ${v.hypersyncUrl}`
      : ""
  }
    start_block: ${v.startBlock}
    contracts:
      - name: ${fam.contract}
        address:
          - "${v.contract}"${
            fam.dynamic
              ? `
      # Wildcard: matched by event signature across every pool address.
      - name: ${fam.dynamic.contract}`
              : ""
          }
`;
}

function effectsFor(v: VenueConfig): string {
  return `// GENERATED by packages/ingest — edit the generator, not this file.
//
// Quote assets on chain ${v.chainId}, lowercase. A swap is a BUY when the
// trader pays one of these. Without a quote asset the direction of a trade is
// undefined, so token/token pools carry quoteSide = null and are skipped by
// any analysis that needs a money side.
export const QUOTES: Record<string, number> = ${JSON.stringify(v.quoteAssets, null, 2)};

export function quoteSideOf(token0: string, token1: string): number | undefined {
  if (token1.toLowerCase() in QUOTES) return 1;
  if (token0.toLowerCase() in QUOTES) return 0;
  return undefined;
}
`;
}

const GAS_SNIPPET = `
      gasUsed: BigInt(event.transaction.gasUsed ?? 0),
      effectiveGasPrice: BigInt(event.transaction.effectiveGasPrice ?? 0),
      l1Fee: BigInt(event.transaction.l1Fee ?? 0),`;

function handlersFor(v: VenueConfig): string {
  const header = `// GENERATED by packages/ingest — edit the generator, not this file.
//
// Venue: ${v.id} (${v.kind}, chain ${v.chainId}) → schema "${v.schema}"
// \`creator\` here is ${v.creatorRole}.

import { indexer } from "envio";
import { quoteSideOf } from "./effects.js";

`;

  if (v.kind === "univ4" || v.kind === "launchpad-v4") {
    return `${header}
indexer.onEvent({ contract: "PoolManager", event: "Initialize" }, async ({ event, context }) => {
  const t0 = event.params.currency0.toLowerCase();
  const t1 = event.params.currency1.toLowerCase();
  context.Pool.set({
    id: event.params.id,
    token0: t0,
    token1: t1,
    feePips: Number(event.params.fee),
    tickSpacing: Number(event.params.tickSpacing),
    creator: (event.transaction.from ?? "").toLowerCase(),
    createdAtBlock: BigInt(event.block.number),
    createdAtTimestamp: BigInt(event.block.timestamp),
    quoteSide: quoteSideOf(t0, t1),
    swapCount: 0n,
  });
});

indexer.onEvent({ contract: "PoolManager", event: "Swap" }, async ({ event, context }) => {
  const pool = await context.Pool.get(event.params.id);
  if (!pool) return;
  context.Pool.set({ ...pool, swapCount: pool.swapCount + 1n });
  context.Swap.set({
    id: \`\${event.block.number}-\${event.logIndex}\`,
    pool_id: event.params.id,
    origin: (event.transaction.from ?? event.params.sender).toLowerCase(),
    txHash: event.transaction.hash ?? "",
    amount0: event.params.amount0,
    amount1: event.params.amount1,
    sqrtPriceX96: event.params.sqrtPriceX96,
    tick: Number(event.params.tick),
    liquidity: event.params.liquidity,${GAS_SNIPPET}
    blockNumber: BigInt(event.block.number),
    timestamp: BigInt(event.block.timestamp),
    logIndex: event.logIndex,
  });
});

indexer.onEvent({ contract: "PoolManager", event: "ModifyLiquidity" }, async ({ event, context }) => {
  const pool = await context.Pool.get(event.params.id);
  if (!pool) return;
  context.LiquidityEvent.set({
    id: \`\${event.block.number}-\${event.logIndex}\`,
    pool_id: event.params.id,
    tickLower: Number(event.params.tickLower),
    tickUpper: Number(event.params.tickUpper),
    liquidityDelta: event.params.liquidityDelta,
    blockNumber: BigInt(event.block.number),
    timestamp: BigInt(event.block.timestamp),
    logIndex: event.logIndex,
  });
});
`;
  }

  if (v.kind === "univ3") {
    return `${header}
indexer.onEvent({ contract: "UniswapV3Factory", event: "PoolCreated" }, async ({ event, context }) => {
  const t0 = event.params.token0.toLowerCase();
  const t1 = event.params.token1.toLowerCase();
  context.Pool.set({
    id: event.params.pool.toLowerCase(),
    token0: t0,
    token1: t1,
    feePips: Number(event.params.fee),
    tickSpacing: Number(event.params.tickSpacing),
    creator: (event.transaction.from ?? "").toLowerCase(),
    createdAtBlock: BigInt(event.block.number),
    createdAtTimestamp: BigInt(event.block.timestamp),
    quoteSide: quoteSideOf(t0, t1),
    swapCount: 0n,
  });
});

indexer.onEvent({ contract: "UniswapV3Pool", event: "Swap", wildcard: true }, async ({ event, context }) => {
  const id = event.srcAddress.toLowerCase();
  const pool = await context.Pool.get(id);
  // Not a pool this factory created. Ignore rather than inventing a Pool row
  // we have no creation data for.
  if (!pool) return;
  context.Pool.set({ ...pool, swapCount: pool.swapCount + 1n });
  context.Swap.set({
    id: \`\${event.block.number}-\${event.logIndex}\`,
    pool_id: id,
    origin: (event.transaction.from ?? event.params.sender).toLowerCase(),
    txHash: event.transaction.hash ?? "",
    amount0: event.params.amount0,
    amount1: event.params.amount1,
    sqrtPriceX96: event.params.sqrtPriceX96,
    tick: Number(event.params.tick),
    liquidity: event.params.liquidity,${GAS_SNIPPET}
    blockNumber: BigInt(event.block.number),
    timestamp: BigInt(event.block.timestamp),
    logIndex: event.logIndex,
  });
});

for (const ev of ["Mint", "Burn"] as const) {
  indexer.onEvent({ contract: "UniswapV3Pool", event: ev, wildcard: true }, async ({ event, context }) => {
    const id = event.srcAddress.toLowerCase();
    if (!(await context.Pool.get(id))) return;
    const amount = BigInt(event.params.amount);
    context.LiquidityEvent.set({
      id: \`\${event.block.number}-\${event.logIndex}\`,
      pool_id: id,
      tickLower: Number(event.params.tickLower),
      tickUpper: Number(event.params.tickUpper),
      liquidityDelta: ev === "Mint" ? amount : -amount,
      blockNumber: BigInt(event.block.number),
      timestamp: BigInt(event.block.timestamp),
      logIndex: event.logIndex,
    });
  });
}
`;
  }

  // univ2 — constant product. Reserves come from Sync, which fires in the same
  // transaction as every Swap, so post-trade state is read off the pair rather
  // than derived from a sqrt price that does not exist on this AMM.
  return `${header}
const reserves = new Map<string, { r0: bigint; r1: bigint }>();

indexer.onEvent({ contract: "UniswapV2Factory", event: "PairCreated" }, async ({ event, context }) => {
  const t0 = event.params.token0.toLowerCase();
  const t1 = event.params.token1.toLowerCase();
  context.Pool.set({
    id: event.params.pair.toLowerCase(),
    token0: t0,
    token1: t1,
    feePips: 3000, // v2 is a flat 0.30% everywhere
    tickSpacing: undefined,
    creator: (event.transaction.from ?? "").toLowerCase(),
    createdAtBlock: BigInt(event.block.number),
    createdAtTimestamp: BigInt(event.block.timestamp),
    quoteSide: quoteSideOf(t0, t1),
    swapCount: 0n,
  });
});

indexer.onEvent({ contract: "UniswapV2Pair", event: "Sync", wildcard: true }, async ({ event, context }) => {
  const id = event.srcAddress.toLowerCase();
  if (!(await context.Pool.get(id))) return;
  reserves.set(id, { r0: event.params.reserve0, r1: event.params.reserve1 });
});

indexer.onEvent({ contract: "UniswapV2Pair", event: "Swap", wildcard: true }, async ({ event, context }) => {
  const id = event.srcAddress.toLowerCase();
  const pool = await context.Pool.get(id);
  if (!pool) return;
  context.Pool.set({ ...pool, swapCount: pool.swapCount + 1n });
  const r = reserves.get(id);
  context.Swap.set({
    id: \`\${event.block.number}-\${event.logIndex}\`,
    pool_id: id,
    origin: (event.transaction.from ?? event.params.sender).toLowerCase(),
    txHash: event.transaction.hash ?? "",
    amount0: event.params.amount0In - event.params.amount0Out,
    amount1: event.params.amount1In - event.params.amount1Out,
    reserve0: r?.r0 ?? 0n,
    reserve1: r?.r1 ?? 0n,${GAS_SNIPPET}
    blockNumber: BigInt(event.block.number),
    timestamp: BigInt(event.block.timestamp),
    logIndex: event.logIndex,
  });
});
`;
}

function envFor(v: VenueConfig, apiToken: string): string {
  return `# GENERATED by packages/ingest. Gitignored — contains the shared API token.
ENVIO_API_TOKEN=${apiToken}
ENVIO_RPC_URL=${v.rpcUrl}
ENVIO_PG_HOST=localhost
ENVIO_PG_PORT=5433
ENVIO_PG_USER=postgres
ENVIO_PG_PASSWORD=testing
ENVIO_PG_DATABASE=envio-dev
# The isolation boundary. The launchpad owns "public"; this venue owns its own.
ENVIO_PG_SCHEMA=${v.schema}
ENVIO_INDEXER_PORT=${v.indexerPort}
# Do NOT touch Hasura. Envio auto-tracks its tables on startup, and because
# Hasura is shared this would re-point names like \`chain_metadata\` at this
# venue's schema — observed live: the dashboard reported Base's head as the
# launchpad's, and \`Launch\` vanished from the API.
ENVIO_HASURA=false
ENVIO_TUI=false
`;
}

export function generateVenue(id: string, opts: GenerateOptions): string {
  const v = venue(id);
  if (v.schema === "public") {
    throw new Error(
      `refusing to generate "${id}": schema is "public", which the launchpad dataset owns.`,
    );
  }

  const dir = join(opts.outDir, v.id);
  mkdirSync(join(dir, "src/handlers"), { recursive: true });

  writeFileSync(join(dir, "config.yaml"), configFor(v));
  writeFileSync(join(dir, "schema.graphql"), schemaFor(v.kind));
  // Co-located with the handler that imports it: envio auto-loads
  // `src/handlers/index.ts`, so a sibling import resolves relative to that
  // directory, not to `src/`.
  writeFileSync(join(dir, "src/handlers/effects.ts"), effectsFor(v));
  writeFileSync(join(dir, "src/handlers/index.ts"), handlersFor(v));
  writeFileSync(join(dir, ".env"), envFor(v, opts.apiToken));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: `venue-${v.id}`,
        private: true,
        type: "module",
        scripts: { codegen: "envio codegen", start: "envio start" },
        dependencies: { envio: "3.2.1" },
      },
      null,
      2,
    ) + "\n",
  );

  return dir;
}

export function generateAll(opts: GenerateOptions): readonly string[] {
  return MANAGED.map((id) => generateVenue(id, opts));
}

export function readApiToken(root: string): string {
  try {
    const env = readFileSync(join(root, "indexers/envio/.env"), "utf8");
    return (env.match(/^ENVIO_API_TOKEN=(.*)$/m) ?? [])[1]?.trim() ?? "";
  } catch {
    return "";
  }
}
