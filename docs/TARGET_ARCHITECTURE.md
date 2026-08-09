# Target architecture

**Phase 1 deliverable.** Companion to `CURRENT_ARCHITECTURE.md` (what exists)
and `DATA_INVENTORY.md` (what must survive).

---

## 0. The design constraint that drives everything

From `tools/liquidity.mjs:11`, verified against the code:

> Capturing `ModifyLiquidity` properly means adding a `LiquidityEvent` entity to
> `schema.graphql`, and an entity addition forces envio to drop and rebuild
> every table it owns.

**Envio's migration story is "drop everything and resync."** That single fact
explains most of the current mess. It is why `liquidity.mjs` and `funding.mjs`
exist as separate hand-rolled crawlers writing lowercase tables the indexer
does not own — they were the only way to add data without destroying a sync
already 30M blocks deep.

The consequence for the target: **the schema must be right before the first
block is indexed, because there is no cheap ALTER.** We are reindexing the
venues anyway. This is the one moment where fixing the schema is free, and it
will not come again without paying the same cost.

---

## 1. Target structure

```
packages/
  domain/          Typed, venue-neutral. No I/O, no SQL, no network.
                     Block Token Pool Swap LiquidityEvent MarketState
                     Quote Fill Trade Position Feature Signal
  ingest/          ONE HyperSync client + venue adapters
                     adapters/{univ2,univ3,univ4,launchpad-v4}.ts
                     Emits domain events. Knows nothing about research.
  store/           Postgres access, migrations, dataset versioning
                     raw/ canonical/ derived/ research/  (four namespaces)
  features/        As-of-correct feature construction from canonical data
  sim/             Fill simulation, cost model, capacity ladder
                     (port of fills.mjs + outcomes.mjs)
  research/        Hypotheses, engine, statistics, validation protocol
                     (port of engine.mjs, hypotheses.mjs, stats.mjs, entities.mjs)
  paper/           Prospective recorder (port of papertrade.mjs)
apps/
  cli/             ingest | research | paper | reindex | verify | status
```

Dependency direction is strictly downward. `domain` depends on nothing.
`research` may not import from `ingest`. A hypothesis cannot open a socket.

---

## 2. Disposition of every existing subsystem

### KEEP — port to typed TypeScript, logic unchanged

| From | To | Why |
|---|---|---|
| `research/fills.mjs` (428) | `packages/sim/fills.ts` | Real v4 tick math. Self-test proves it reproduces in-range fills exactly and charges fees rather than double-counting impact |
| `research/outcomes.mjs` (538) | `packages/sim/outcomes.ts` | Censoring, exit rules, size ladder |
| `research/engine.mjs` (432) | `packages/research/engine.ts` | Handles all five backtest lies explicitly |
| `research/stats.mjs` (293) | `packages/research/stats.ts` | Token-level resampling, BH correction |
| `research/hypotheses.mjs` (410) | `packages/research/hypotheses.ts` | The registry |
| `research/entities.mjs` (388) | `packages/features/entities.ts` | Point-in-time reputation |
| `research/features.mjs` (299) | `packages/features/bins.ts` | Prefix-only bin construction |
| `research/selftest.mjs` (478) | `packages/sim/*.test.ts` | **9/9 passing, needs no DB. Becomes the CI gate on day one.** |
| `papertrade.mjs` (1,173) | `packages/paper/` | Frozen params, records rejections |
| `research/winners.mjs`, `audit.mjs`, `ticks.mjs` | `packages/research/` | Supporting analysis |

That is ~4,400 lines of genuinely good logic currently protected by nothing.
**Porting means adding types, not rewriting behaviour.** Any behavioural change
during the port is a bug and must be caught by §6 differential validation.

### MERGE — many into one

| Merge | Into | Why |
|---|---|---|
| 5 Envio projects (`indexers/envio` + 4 venues) | 1 parameterised project, N venue configs | `venue.mjs` already generates 4 of them from a registry. Extend the generator to cover the launchpad rather than exempting it |
| `funding.mjs` + `liquidity.mjs` | `packages/ingest/hypersync.ts` | Two copies of the same client, same retry, same token reader |
| `liquidity_event` + `native_transfer` tables | First-class `LiquidityEvent` / `NativeTransfer` canonical entities | The workaround's reason expires the moment we reindex |
| `extract.mjs` + `venue-extract.mjs` | `packages/store/timelines.ts` behind a venue adapter | Same output shape, two code paths, one of them unreachable |
| `verify.mjs` + `verify-invariants.mjs` + `verify-auction-onchain.mjs` | `apps/cli verify` | Three entry points, one concern |

### REWRITE

| What | Why |
|---|---|
| Database schema | 50 tables in `public` mixing raw, derived, and research. Split into four namespaces with explicit dataset versions |
| Venue schema | Add token metadata, decimals, quote price path, gas. Without these no Base profitability claim is possible (`CURRENT_ARCHITECTURE.md` §9) |
| `tools/venue.mjs` | Becomes `apps/cli ingest`, with the `envio dev` guard as a hard check rather than a comment |

### ARCHIVE — branch `archive/product-surface`, then delete from `main`

`apps/dashboard/`, `api/`, `supabase/`, `queries/`, `vercel.json`,
`tools/vercel-build.mjs`, `deploy/`. ~4,800 lines plus a deployment pipeline.

Working software that serves a real product — and none of it acquires data,
discovers an edge, validates one, or executes one. Recoverable with one
`git checkout`.

### DELETE outright

| What | Evidence |
|---|---|
| `raw_events`, `NativeTransfer` tables | 0 rows, verified |
| `TokenHourData`, `LaunchpadDayData`, `AuctionBidder` | Read by nothing |
| 5 materialised views in `analytics.sql` | Never materialised; `pg_matviews` empty |
| `tools/analytics.mjs` | Sole purpose is the views above, which serve the archived dashboard |
| `tools/rpc.py` | Referenced only by a doc pointing at a nonexistent path |
| `tools/keccak.py` | 6 lines; replace with a TS keccak in `verify` |
| `docs/research/1.md`, `2.md` | 2,077 lines, superseded by `SPEC.md` |
| `docs/FINDINGS.md` | Superseded by `docs/research/FINDINGS.md` |
| `snapshots/*.dump` ×3 early | 112 KB each, blocks 6.4M–7.0M, worthless |

---

## 3. The venue adapter — the core abstraction

The one interface that makes a hypothesis venue-agnostic:

```ts
interface VenueAdapter {
  readonly id: VenueId;              // "base-v3" | "rh-launchpad" | ...
  readonly chainId: number;
  readonly kind: "univ2" | "univ3" | "univ4" | "launchpad-v4";
  readonly creatorRole: CreatorRole; // NOT "creator" — see below

  poolsFrom(log: Log): Pool | null;
  swapsFrom(log: Log): Swap | null;
  quoteAsset(pool: Pool): Token | null;
  /** Venue-specific fill math. v2 is x*y=k; v3/v4 walk ticks. */
  simulateFill(state: MarketState, size: Quote): Fill;
}
```

`creatorRole` is typed, not a string comment. `REPLICATION.md` establishes that
`creator` off-launchpad is a **different entity** — pool-opener, not the person
who pressed the button. Making it a required field of the adapter means a
replication result physically cannot be printed without its qualifier, so
"creator reputation replicates" can never be claimed when the honest statement
is "pool-opener reputation replicates."

**v2 needs its own fill model.** `venues.config.mjs:143` already flags this:
constant-product, not concentrated liquidity, so the v4 tick-walking simulator
does not transfer. `simulateFill` on the adapter is where that lives.

---

## 4. Data model — four namespaces

| Namespace | Contains | Mutability |
|---|---|---|
| `raw` | Exactly what the chain emitted: logs, block/tx context | Immutable, append-only |
| `canonical` | Deterministically reconstructed: pools, swaps, liquidity, token metadata, prices | Reproducible from `raw` |
| `derived` | Features, with `observed_at` / `block_number` on every row | Reproducible from `canonical` |
| `research` | Hypothesis results, splits, paper trades | Append-only, versioned |

Every dataset carries `(dataset_version, code_version, ceiling_block)`. A
research result that cannot name all three is not reproducible and CI rejects it.

**As-of enforcement.** Every derived row carries the block it was observed at. A
feature at block N containing information from N+1 is a schema violation, not a
code review finding. The two crawl frontiers recorded in `DATA_INVENTORY.md` §2
(`modify_liquidity` @ 30,943,677, `native` @ 31,624,553) become first-class
`frontier` rows rather than cursor tables read by convention.

---

## 5. Parallel venue validation

The default output of running a hypothesis:

```
$ cli research run creatorRateShrunk --venues all

hypothesis: creatorRateShrunk        dataset v3  code 8a1f2c3  ceiling 31,829,077

  venue          n     AUC    holdout   net @ $100   net @ $1k   capacity
  rh-launchpad   7,685  0.766   0.741      +11.5%      +2.1%      $840
  base-v4       62,153  0.612   0.598       +3.2%      -1.4%      $310
  base-v3        8,083  0.554   0.549       +0.8%      -3.9%      $120
  base-v2       36,553  0.508   0.502       -0.4%      -6.2%       $45
  ─────────────────────────────────────────────────────────────────────
  verdict: VENUE-SPECIFIC — survives on launchpad, decays with pool age
```

Venues run concurrently because they are independent reads. The comparison is
the product, not a footnote. The distinction the mission asks for —
venue-specific vs structural vs market-wide alpha — is the last line.

---

## 6. Differential validation (Phase 6, non-negotiable)

The port must not silently change results. Before the old code is deleted:

1. Pin `RESEARCH_MAX_BLOCK` to the recorded ceiling 31,829,077.
2. Run every hypothesis in `hypotheses.mjs` through the **old** `.mjs` engine.
3. Run the same set through the **new** TypeScript engine on the same data.
4. Diff. Any material discrepancy is explained before merge, never accepted.

The launchpad backup in `DATA_INVENTORY.md` §4 exists precisely so step 2 is
reproducible after the venue schemas are dropped.

---

## 7. CI — from zero

```yaml
install → typecheck (strict, ALL packages) → lint → unit tests
        → sim self-test (9 checks, no DB)
        → schema validation → build → determinism check
```

Two rules with teeth:

- **No `tools/`-shaped hole.** The root `tsconfig.json` currently excludes the
  9,889 lines that produce every alpha claim. In the target, `tsc --strict`
  covers every package or CI fails.
- **`selftest` runs on every push.** It needs no database and takes seconds.
  There has never been a reason for it not to be a gate.

Determinism check: run one hypothesis twice against a pinned ceiling; identical
output or fail.

---

## 8. Execution order from here

| Phase | Work | Gate |
|---|---|---|
| 2 ✅ | Inventory + backup | `DATA_INVENTORY.md`, 909 MB+ dump |
| 3 | Archive product surface; delete dead code; drop venue schemas | Backup verified first |
| 4 | `packages/domain` + `packages/store` schema + migrations | Typecheck |
| 5 | `packages/ingest` — one client, four adapters; reindex venues | Row counts vs `DATA_INVENTORY.md` §3 |
| 6 | Port `sim` → `research` → `paper` to typed TS | §6 differential validation |
| 7 | CI/CD | All green on a clean clone |
| 8 | Documentation | Describes the code that exists |
| 9 | Final audit | The nine questions in the mission brief |

**Phase 5 is the long pole** — reindexing four venues under a schema that can
actually answer the profitability question. Everything before it is cheap;
everything after it depends on it.

---

## 9. Project laws (enforced where marked ⚙ = CI-checkable)

1. One canonical implementation per responsibility.
2. ⚙ TypeScript, strict, no implicit `any`, every package typechecked.
3. Raw chain facts are immutable.
4. ⚙ Derived data is reproducible from raw + code version.
5. ⚙ Every derived row carries its as-of block.
6. Research may not import from `ingest`.
7. Venue-specific logic lives only in adapters.
8. Hypotheses consume canonical observations, never SQL.
9. ⚙ Simulation includes fees, gas, impact, and capacity.
10. ⚙ Alpha claims require holdout results.
11. Destructive migrations require a verified backup first.
12. ⚙ No dead code — unused exports fail CI.
13. ⚙ No silent failures — refusals are typed and counted.
14. ⚙ Every dataset has a version.
15. ⚙ Every result names `(dataset_version, code_version, ceiling_block)`.
