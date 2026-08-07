# poolstrade.dev — Uniswap Launchpad analytics (Robinhood Chain)

A Goldsky subgraph whose only job is to know about a Uniswap Launchpad token as
early as it is possible to know about it, and to price it.

Public dashboard: **poolstrade.dev** (Vite app in `apps/dashboard/`, deployable to Vercel).

Everything below was derived from verified ABIs and live logs on Robinhood
Chain — no event name, address, or field in this repo was guessed.

---

## Quick start

Requires Node >= 22 and, for the Envio indexer only, Docker.

```bash
npm run setup
```

| command | what it does |
| --- | --- |
| `npm run verify` | structure, secret hygiene and config/schema parity across both indexers |
| `npm test` | pricing regression tests (tick math, ETH/USD, initial liquidity) |
| `npm run subgraph:build` | codegen + compile the Goldsky subgraph |
| `npm run subgraph:deploy` | build, deploy and tag `live` |
| `npm run subgraph:status` | sync state of the deployed subgraph |
| `npm run envio:dev` | start/resume the Envio indexer (Postgres + Hasura in Docker) |
| `npm run envio:stop` | stop the indexer process — **keeps** the database |
| `npm run envio:reset` | re-sync Envio from the start block |
| `npm run envio:clean` | tear down Envio's database and Docker stack |
| `npm run crosscheck` | diff Envio against the deployed subgraph |
| `npm run snapshot` | pg_dump the indexed database to `snapshots/` |
| `npm run snapshot:list` | list snapshots and how far synced each one was |
| `npm run dashboard` | dashboard on http://127.0.0.1:5173 |
| `npm run typecheck` | dashboard + envio |

`envio:stop` and `envio:clean` are separate on purpose — envio's own `envio stop`
deletes the database despite its name, so it is only reachable as `clean`.

Editing `schema.graphql` or `config.yaml` forces a full re-index on the next
`envio:dev`, so take a snapshot before you do — see
[indexers/envio/README.md](indexers/envio/README.md).

`npm run verify` is the one to run first on a fresh clone — it fails loudly if
the two indexers have drifted apart or a credential has been committed.

---

## What the chain actually looks like

The original plan assumed the `LiquidityLauncher` carries launch parameters,
auction times, pool details and status. It does not. The verified ABI at
`0x00004c4ccc709Ef590F7C81102C0689F0263D4e9` contains **two events, total**:

```
TokenCreated(address indexed tokenAddress)
TokenDistributed(address indexed tokenAddress, address indexed strategy, uint256 amount)
```

No `launchId`. No `auctionStart` / `auctionEnd`. No pool, hook, fee or tick
spacing. The launcher is a thin coordinator; the entire lifecycle lives in the
contracts it hands off to. A subgraph built against the assumed shape would
compile, deploy, sync — and return empty fields forever.

### The real lifecycle

There are two distinct paths, and roughly 60/40 of launches take the first one.

**Path A — instant liquidity (828 of 1,371 launches).** The token is created,
the pool is initialized, and liquidity is deposited **in a single transaction**:

```
UERC20Factory.TokenCreated(token, {description, website, image, extraData})
LiquidityLauncher.TokenCreated(token)
PoolManager.Initialize(poolId, currency0, currency1, fee, tickSpacing, hooks, sqrtPriceX96, tick)
PoolManager.ModifyLiquidity(poolId, sender, tickLower, tickUpper, liquidityDelta, salt)
Strategy.DistributionInitialized(distributor, token, totalSupply)
Strategy.TokenLaunched(poolId, token, recipient, PoolKey)
LiquidityLauncher.TokenDistributed(token, strategy, amount)
```

Launch, pool creation, and liquidity are atomic. There is no window between
"created" and "tradeable" to detect.

**Path B — continuous clearing auction (606 auctions, 133 migrated so far).**
`AuctionCreated` fires, bidders submit into a descending-price auction over many
blocks, a clearing price is discovered, then `migrate()` initializes the pool at
that price and emits `Migrated`. This path is where genuine pre-launch alpha
exists — demand is measurable before any pool is live.

**Path C — `TokenSplitter`.** Tokens are split to recipients; no pool ever
exists. Modelled as `status: SPLIT` so these do not pollute "awaiting pool".

---

## The three decisions that make this correct

### 1. Strategy events are matched by signature, not by address

`TokenLaunched` — the event that means "this token is now tradeable" — is not
emitted by the launcher. It is emitted by whichever **strategy** contract the
launcher was pointed at, and the strategy is a runtime parameter of
`distributeToken()`, not a fixed deployment.

**17 distinct strategy contracts have already been used on this chain**, and
new ones appear continuously:

| strategy | distributions |
| --- | --- |
| `0x05d552391067389ee44fec3924157ed33f976000` | 587 |
| `0xce57498d3474dcc244dfb6710ffbe6d4441cd2b2` | 465 |
| `0x60d73b21cdf2ea846ab3d58699bbbb8f29d72491` | 225 |
| `0x8b7dceb5639db986fcf86606c74e6300c40fe3cd` | 120 |
| …13 more | 88 |

The obvious fix — a dynamic data source template created on `TokenDistributed`
— **does not work here**, and this is the trap worth naming explicitly:
graph-node only applies a dynamic data source from the *next* block onward, but
`TokenLaunched` is emitted **earlier in the very same transaction** than the
`TokenDistributed` that reveals the strategy address. A template-based subgraph
silently misses every instant launch.

The construction that works is a data source with **no `address` field**, which
matches the event signature across every contract on the chain. It captures all
17 strategies, catches new ones the moment they are deployed, and stays atomic.

The same reasoning applies to three other data sources, each verified against
live logs:

| data source | distinct emitters found | pinning to one would lose |
| --- | --- | --- |
| token factory | 3 | metadata for 13 tokens |
| auction factory | 3 | 3 auctions |
| auction contracts | 606 | — (templates would race same-block bids) |
| strategies | 17 | ~40% of launches |

Handlers guard with an entity lookup, so an unrelated contract that happens to
share a signature costs one store read and returns.

### 2. `creator` comes from `tx.from`, never from `creator()`

`UERC20` exposes a `creator()` view. On this deployment it returns
**the LiquidityLauncher itself** for every launchpad token — verified against
token `0xf188…2877`, whose `creator()` is `0x00004c4c…` while the address that
actually launched it was `0xbfe1b266…`. Using the obvious getter would file all
1,371 launches under a single "creator" and quietly destroy every
creator-reputation query.

### 3. The USD price feed is pinned to poolIds, not resolved by symbol

This chain carries **dozens of vanity-address impostors literally named
"USDC"** — "United States Dump Coin", "United States Debt Coin", and others at
addresses ending in `7777`. Any symbol- or name-based stablecoin lookup would
eventually price the entire subgraph off a scam pool.

`ethPriceUSD` is therefore derived from two hard-pinned native-ETH/USDG v4
pools, and the deeper of the two wins, so draining the thin pool cannot capture
the feed. A candidate outside a sane band is discarded rather than written.

Verified: `sqrtPriceX96 = 3425427624972252341784649` with (18, 6) decimals
yields **$1869.26**, against the explorer's independently sourced $1869.87.

---

## Pricing

| quantity | source |
| --- | --- |
| `ethPriceUSD` | pinned native-ETH/USDG v4 pools, deeper one wins |
| `token.priceETH` | `sqrtPriceX96` of the launch pool, decimal-adjusted |
| `token.priceUSD` | `priceETH × ethPriceUSD` |
| `token.marketCapUSD` | `totalSupply × priceUSD` (fully diluted — launch supply is fully minted) |
| `token.priceMultiple` | `priceUSD / initialPriceUSD`, i.e. multiple since launch |
| `token.athPriceUSD` | running high |
| `swap.amountUSD` | quote-side amount, converted through the feed |
| `pool.initialLiquidity*` | reconstructed via tick math (see below) |

**Uniswap v4 does not emit token amounts on `ModifyLiquidity`** — only a
liquidity delta — so initial liquidity is reconstructed from
`getAmountsForLiquidity` implemented in AssemblyScript over `BigDecimal`.

This was validated end-to-end against the live UNICORN launch: liquidity
`50049157697948256025510` over ticks `[-208980, 198060]` reconstructs to
`amount1 = 999999999.9999999…` tokens and `amount0 = 0` ETH — exactly the 1e9
supply that transaction moved into the PoolManager.

That zero is worth reading twice. **Instant launches open single-sided: all
token, no ETH.** There is no ETH floor in the pool at t=0; every unit of ETH in
it arrives from buyers. Any bot treating `initialLiquidityUSD` as a safety
metric on these pools is measuring nothing.

Swap direction was verified against real trades in a launch pool
(`amount0 = -0.1 ETH`, `amount1 = +38,296,624 tokens` → buy), confirming v4
emits the swapper's `BalanceDelta`: positive means the swapper receives.

---

## Layout

An npm workspace root with three deliverables: two indexers over the same data,
and one dashboard on top.

```
indexers/goldsky/          Goldsky subgraph — the reference implementation
  subgraph.yaml              6 data sources, 3 of them addressless
  schema.graphql             entities, immutability, derived relations
  abis/                      7 ABIs — 5 verbatim from verified contracts,
                             2 reconstructed from live logs
  src/launcher.ts            TokenCreated / TokenDistributed
  src/tokenFactory.ts        metadata (description, website, image)
  src/strategy.ts            TokenLaunched / Migrated / MigrationFailed
  src/auction.ts             auction creation, bids, clearing price
  src/poolManager.ts         pool init, liquidity, swaps, pricing
  src/pricing.ts             sqrtPriceX96 math, tick math, ETH/USD feed
  src/entities.ts utils.ts   get-or-create, safe reads, day buckets
  scripts/validate.mjs       validates a deployment against raw chain logs

indexers/envio/            Envio HyperIndex — independent second implementation
  config.yaml                same chain, start block, addresses and events
  schema.graphql             same entities and field names
  src/handlers/index.ts      all handlers (must live in this directory)
  scripts/crosscheck.mjs     diffs envio against the subgraph

apps/dashboard/            Vite + React UI over the subgraph
api/                       Vercel serverless functions (token-holding proxy)
queries/                   example + alpha GraphQL queries
docs/FINDINGS.md           every on-chain fact, with how it was checked
tools/verify.mjs           whole-repo verifier — structure, secrets, parity
tools/sql/analytics.sql    derived views: rolling windows + per-wallet PnL
tools/analytics.mjs        applies/refreshes those views, tracks them in Hasura
deploy/                    self-hosting the indexer — see deploy/README.md
  docker-compose.yml         postgres + hasura + indexer + analytics + caddy
  Dockerfile                 the envio indexer image
  Caddyfile                  TLS, and an allowlist of exactly one path
  harden-hasura.mjs          row limits on the anonymous role (required)
  bootstrap.sh               provisions a fresh Debian/Ubuntu box
```

`api/` sits at the repo root because that is where Vercel looks for functions.
`apps/dashboard/vite.config.ts` imports the proxy from there directly, so local
dev and production run the *same* file rather than two copies that drift.

### Two indexers, one dataset

The point is not redundancy for its own sake. A single indexer is
self-consistent by construction — it agrees with itself no matter how wrong it
is. The `decimals`-coerced-to-zero bug found here never threw, never failed a
deploy, and would have silently scaled a token's price by 10^18. Two
implementations against the same verified ABIs but different runtimes
(AssemblyScript/graph-node vs TypeScript/Postgres) disagree loudly when either
drifts.

```bash
npm run crosscheck
```

It diffs launches, tokens and globals field-by-field and exits non-zero on any
mismatch. To avoid reporting sync progress as corruption, it compares only rows
settled in both — entities whose last mutation was at or before
`min(head_goldsky, head_envio)`.

Configuration drift is the other risk, so it is asserted rather than assumed:

```bash
npm run verify
```

checks that both indexers watch the same chain, the same start block, the same
pinned addresses and the same event set, and that both schemas expose the same
13 entities with identical field names — plus secret hygiene and structure.

Entity shapes and field names are deliberately identical across the two, with
one forced exception: `Global` is a reserved type name in envio, so its
equivalent entity is `GlobalStats`. Setup, secret handling and the two envio
footguns are documented in [indexers/envio/README.md](indexers/envio/README.md).

### Dashboard

```bash
cp apps/dashboard/.env.example apps/dashboard/.env.local
```

Set `GOLDSKY_API_TOKEN` in that file, then:

```bash
npm run dashboard
```

Open http://127.0.0.1:5173. The UI calls `/api/graphql`; the Goldsky token
stays on the server (Vite middleware locally, a Vercel function in production).

**Deploy to Vercel:** Root Directory = **repo root**, not `apps/dashboard` —
`vercel.json` and the `api/` functions live at the root and the build is driven
through the workspace. Set `GOLDSKY_API_TOKEN` in project env. See
[apps/dashboard/README.md](apps/dashboard/README.md).

Two ABIs are reconstructed because their contracts are unverified on the
explorer. Both were recovered from live log topics and confirmed against the
public signature database:

- `TokenLaunched(bytes32,address,address,(address,address,uint24,int24,address))`
- the CCA auction's `BidSubmitted` / `BidExited` / `TokensClaimed` /
  `ClearingPriceUpdated`

`Migrated` is declared with `indexed bytes32` where the contract declares an
indexed `PoolKey` struct. Solidity hashes an indexed struct, and for a v4
`PoolKey` that hash *is* the `poolId` — same wire format, and graph-node cannot
decode indexed tuples. Verified against `PoolManager.Initialize` for poolId
`0xc38ad275…da901` at block 8780488.

---

## Deploy

The Goldsky CLI ships as **`@goldskycom/cli`**, and the binary it installs is
called `goldsky`. There is no `goldsky` package on npm — `npx goldsky …` on a
clean machine fails with `404 Not Found`. It is already a devDependency here,
so `npm run setup` brings it in and it resolves inside the workspace.

```bash
npm run setup
```

That installs the workspaces (subgraph + dashboard) and the standalone envio
indexer. Then build the subgraph:

```bash
npm run subgraph:build
```

Authenticate. This opens a browser; on a headless box, create a CLI token in
the Goldsky dashboard and pass `--token` (or set it per-command) instead.

```bash
npm run login -w indexers/goldsky
```

Deploy. The version comes from `indexers/goldsky/package.json`'s `version`
field, so bump that and the deploy, log and status scripts all follow:

```bash
npm run subgraph:deploy
```

Network slug is `robinhood-mainnet` (chain id 4663) — confirmed against
Goldsky's supported-networks table. Subgraphs, Mirror, and RPC are all
supported on this chain.

`npm run subgraph:deploy` already applies `--tag live`, so consumers can hold a stable
URL across versions and never chase a version number:

```
https://api.goldsky.com/api/public/<project>/subgraphs/uniswap-launchpad-rh/live/gn
```

Watch it sync:

```bash
npm run subgraph:status
```

```bash
npm run subgraph:logs
```

**Read `Status:` on every deploy.** A subgraph that fails on its first block
still reports `(Active)` and still serves GraphQL — it just serves nothing. The
line that matters is `Status: healthy` vs `Status: failed`, plus
`hasIndexingErrors` in the `_meta` query.

Then validate it against the chain rather than trusting it:

```bash
npm run subgraph:validate -- https://api.goldsky.com/api/public/<project>/subgraphs/uniswap-launchpad-rh/live/gn
```

`validate.mjs` recomputes expected counts from raw `eth_getLogs` at the
subgraph's own head block and spot-checks a known launch down to its
reconstructed initial liquidity. It exits non-zero on any mismatch, so it drops
straight into CI.

### Two runtime traps that only surface after deploy

Both of these compile cleanly and only abort once real data hits them, which is
why `graph build` passing means very little on its own.

**1. Contract bindings resolve per data source, not per module.**
`getOrCreateToken()` lives in `indexers/goldsky/src/entities.ts` and calls
`UERC20.bind()`. Any
data source whose handlers reach that helper must list `UERC20` in its own
`abis:` block — sharing a TypeScript module does not share the ABI. Missing it
is a fatal indexing error (`Could not find ABI for contract "UERC20"`), not a
build error. All six data sources here declare it, deliberately, even the ones
that do not currently need it.

**2. An empty string is falsy in AssemblyScript.** graph-ts generates
`set field(v) { if (!v) this.unset(field) }` for every nullable `String`
column, so assigning `""` *unsets* the column and the getter hands back `null`.
Reading it back with `token.website!` then aborts the handler — and most
launchpad tokens ship with an empty `website`. Build strings for logging from
local variables, never by reading back through a nullable getter.

A third, quieter one is already fixed in `indexers/goldsky/src/entities.ts`:
graph-ts generates
`set decimals(value: i32)` for a **nullable `Int`**, and its getter returns `0`
for null. Assigning `null` silently becomes `0`, and 0 decimals would scale
every price and volume for that token by 10^18. Nullable ints must be written
with `entity.set("decimals", Value.fromNull())` and read through
`entity.get("decimals")`.

### Other CLI commands worth knowing

| command | use |
| --- | --- |
| `goldsky subgraph pause \| start <name>/<version>` | stop/resume indexing without deleting |
| `goldsky subgraph update <name>/<version>` | change settings on a live deployment |
| `goldsky subgraph delete <name>/<version>` | tear down |
| `goldsky subgraph webhook` | push new launches out instead of polling |
| `goldsky subgraph deploy … --graft-from <name>/<version>` | redeploy mapping changes without re-syncing 36M swaps |

`--graft-from` is the one to remember. Once the first sync is done, grafting a
new version off the old one at its head block turns a multi-hour backfill into
minutes. Note that grafted subgraphs cannot change the schema in incompatible
ways — for a schema break you pay the full sync again.

The CLI also emits anonymous telemetry by default; opt out per
`https://docs.goldsky.com/anonymous-telemetry` if that matters to you.

---

## Sync cost, and the one tuning knob

`startBlock` is **4727385** everywhere — the block of the first `TokenCreated`
the launcher ever emitted. The contract was deployed at 3338007 but sat unused
for 1.39M blocks; indexing from 0 as originally planned would scan 4.7M empty
blocks for nothing.

Measured event volume from the first launch to chain head (~23.1M blocks):

| event | count | note |
| --- | --- | --- |
| launcher `TokenCreated` | 1,371 | the launches |
| launcher `TokenDistributed` | 1,486 | |
| `TokenLaunched` | 828 | instant path |
| `AuctionCreated` | 606 | auction path |
| `Migrated` / `MigrationFailed` | 133 / 17 | |
| PoolManager `Initialize` | ~380k | filtered to launch pools in-handler |
| PoolManager `ModifyLiquidity` | ~2.5M | filtered in-handler |
| PoolManager `Swap` | **~36M** | filtered in-handler |

Swaps dominate backfill by three orders of magnitude. Everything else syncs in
minutes.

This only costs you once. At chain head the rate is ~1.6 swaps/block, which is
nothing — **detection latency is realtime either way**. If you want the launch
feed live before the trading backfill finishes, split the PoolManager data
source into a second subgraph and point the bot at the core one; the launch
entities carry no dependency on swap data.

---

## Reliability

- Every metadata read is a `try_` call. A token that reverts on `name()` lands
  with `null`, never a failed block.
- Token names are attacker-controlled, so they are stripped of null bytes and
  length-capped before hitting Postgres.
- No handler assumes event order. `TokenLaunched` arrives *before*
  `TokenDistributed` in the same transaction, so status is never downgraded and
  every handler create-or-loads.
- Counters clamp at zero rather than underflowing a `BigInt`.
- Reorgs are handled by graph-node, and Goldsky's indexer reverts and re-applies
  automatically.
- `Swap`, `Bid` and `LaunchEvent` are `immutable: true`; there are no array
  fields anywhere, and every one-to-many is `@derivedFrom`.

---

## Derived analytics (rolling windows + wallet PnL)

Two questions the indexer entities cannot answer on their own, answered by
Postgres materialized views over the rows the indexer already writes. Envio
only — a subgraph cannot express a cross-wallet cost-basis join.

```bash
npm run analytics:apply     # create the views, track them in Hasura, refresh
npm run analytics:watch     # keep them fresh (default every 30s)
```

`apply` is idempotent and **must be re-run after `envio dev -r`**, because a
reset drops the public schema and takes the views with it.

### Why windows exist

`Token.volumeUSD` is all-time cumulative. Read next to DexScreener's 6H panel
it looks catastrophically wrong — TRASH showed $12.19M against their $36K — and
it is not: they are different questions and the column was unlabelled. Matched
window against matched window, on the same pool, at the same moment:

| | ours (6h) | DexScreener (6H) |
|---|---|---|
| volume | $34,066 | $36K |
| txns | 260 | 281 |
| traders | 134 | 135 |
| price | $0.0000676949 | $0.0₄6790 |

`token_window_stats` carries 5m/1h/6h/24h volume, txns, buy/sell split, unique
traders, and the window's open price; the dashboard's window selector reads it.

### Why PnL is shaped the way it is

`wallet_token_pnl` uses weighted-average cost basis per (wallet, token), and
`wallet_pnl` rolls it up. Three constraints, each of which produced garbage
when it was missing:

1. **Canonical pools only.** Mirrors the indexer's `isCanonicalPool` rule. An
   impersonator token launched as "Ethereum"/ETH carries roughly the real ETH
   price but has three trades, all in an unblessed pool. Valuing a bag of it at
   that price invented **$4.2 billion** of profit for one wallet.
2. **Unrealized is capped by liquidity.** A bag larger than the token's whole
   24h volume cannot be sold at screen price. `totalPnlUSD` is built from the
   capped figure; the uncapped mark stays visible as `markUnrealizedPnlUSD`.
3. **Realized is the honest number** — proceeds minus observed basis. Rank
   wallets by it; treat unrealized as a claim.

Two flags travel with every row and are surfaced as badges in the UI:

- `basisComplete: false` — the wallet sold more than it bought in indexed
  pools, so it received tokens by airdrop, auction settlement, or transfer.
  Those units have no basis and its profit is overstated. **The current top
  three wallets by realized PnL are all in this state** (they share a `0x4337`
  vanity prefix — one bot fleet).
- `liquidityCapped: true` — constraint 2 bit on this row.

Cost basis covers swaps only; ERC-20 `Transfer` is not indexed.

---

## Landing page and waitlist

While the indexer runs on a laptop there is nothing public for a dashboard to
talk to, so **poolstrade.dev serves a waitlist page instead**. Local development
is unaffected: `npm run dashboard` is still the dashboard.

```bash
npm run dashboard      # the dashboard, as always
npm run landing        # the landing page
```

### The dashboard is removed from the production bundle, not hidden

`VITE_LANDING_ONLY=true` switches `main.tsx` between two dynamic imports. Vite
replaces the flag with a string literal at build time, so Rollup proves one
branch dead and drops it. That is a real exclusion, and it is checked rather
than assumed — grep the built assets:

| build | `App` chunk | "Smart money" | "Join waitlist" |
|---|---|---|---|
| `npm run dashboard:build` | 46 kB | present | absent |
| `VITE_LANDING_ONLY=true …` | not emitted | absent | present |

Nobody can read the dashboard's queries, entity names, or the indexer endpoint
out of a bundle that does not contain them.

### Waitlist

Signups go to Supabase through `api/waitlist.ts`, **server-side**. The browser
posts same-origin to `/api/waitlist`, so `connect-src 'self'` in `vercel.json`
keeps working untouched and the Supabase key never ships to a visitor.

Setup, once:

1. Create a Supabase project.
2. SQL Editor → paste `supabase/waitlist.sql` → Run.
3. Vercel → Settings → Environment Variables:

| variable | value |
|---|---|
| `VITE_LANDING_ONLY` | `true` |
| `SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `SUPABASE_ANON_KEY` | the anon/publishable key |

Read signups in the Supabase table editor, or `select * from waitlist_daily;`.

The RLS policy grants **insert and nothing else** — no select, no update, no
delete. Someone who extracts the key can add strangers to a waitlist; they
cannot enumerate who is on it.

Duplicate signups return "You're already on the list" rather than an error: the
unique index is on `lower(email)`, and the endpoint turns the resulting `23505`
into a success. A hidden honeypot field drops bots before any Supabase call —
it answers `200`, because a bot told it failed just retries without the field.

---

## Known gaps

- **Bid amounts assume a native-ETH-denominated auction** (18 decimals). Every
  auction observed on this chain raises native ETH; an auction denominated in a
  6-decimal stable would report `totalBidETH` 1e12 too high. If a non-ETH
  auction ever appears, read the quote currency out of `AuctionCreated`'s
  `configData` and scale accordingly.
- **`Token` rows can exist without a `Launch`** if someone calls a launchpad
  factory directly without going through the launcher. `Launch` is the
  authoritative set — query `launches`, not `tokens`, when you mean "launches".
- **Market cap is fully diluted.** Launch supply is fully minted at creation, so
  FDV and circulating are the same thing here, but tokens are frequently locked
  in LP positions — treat it as FDV.
- `configData` on `AuctionCreated` is stored raw rather than decoded; its layout
  is not recoverable from the unverified auction contract with confidence.
- **Wallet PnL has no off-swap cost basis.** ERC-20 `Transfer` is not indexed,
  so airdropped, auction-settled, and transferred-in tokens look free. Rows
  where this bites are flagged `basisComplete: false` rather than hidden.
- **Live subscriptions are opt-in and unauthenticated.** `LIVE_WS_ENDPOINT`
  opens a direct browser→Hasura WebSocket that bypasses the operation
  allowlist the HTTP proxy enforces, so the browser can run anything the
  `public` role permits. Left empty by default; the dashboard falls back to a
  15s poll. Put a restricted read-only role in front of it before exposing it
  publicly.
- **Window views are only as fresh as the last refresh.** Without
  `npm run analytics:watch` running, the 5m/1h/6h/24h columns freeze at
  whenever `apply` last ran.
