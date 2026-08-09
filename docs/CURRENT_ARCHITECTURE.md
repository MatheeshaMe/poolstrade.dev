# Current architecture — forensic audit

**Audit date:** 2026-08-09
**Method:** every claim below was measured from the repository or the live
database. Comments and existing documentation were treated as unverified
hearsay and checked against the code or the data. Where a comment turned out to
be wrong, that is called out.
**Status:** Phase 0. No code was modified to produce this document.

---

## 0. The one-paragraph summary

This repository began life as a **product** — a launchpad explorer at
poolstrade.dev with a waitlist and a Goldsky subgraph (commit `e5b1f72`,
"Initial commit: launchpad subgraph + poolstrade.dev dashboard"). It has since
pivoted into a **research engine** for finding trading edges. The pivot was
never completed: the product layer is still fully present and still deployed,
the research layer was bolted on beside it in an untyped language, and a
third wave of work — multi-venue indexing for Base — was added a week ago and
is not yet connected to anything that produces a result.

The result is three architectures sharing one repository, one database, and one
HyperSync token, with no CI to hold any of it together.

---

## 1. Actual data flow, traced

```
                        HyperSync (4663 Robinhood, 8453 Base)
                                     │
        ┌────────────────┬───────────┴───────────┬──────────────────┐
        │                │                       │                  │
   [INGEST 1]       [INGEST 2]              [INGEST 3]         [INGEST 4]
   indexers/envio   indexers/venues/×4      tools/funding      tools/liquidity
   Envio framework  Envio framework         hand-rolled        hand-rolled
   TypeScript       generated TS            fetch() client     fetch() client
        │                │                       │                  │
        ▼                ▼                       ▼                  ▼
   public schema    rh_v4  base_v4          native_transfer    liquidity_event
   50 tables        base_v3 base_v2         address_first_seen
   10.1 GB          9.2 GB combined         724 MB             1.4 GB
        │                │                       │                  │
        └────────────────┴───────────┬───────────┴──────────────────┘
                                     │
                          ONE Postgres (envio-postgres:5433)
                                     │
                 ┌───────────────────┼────────────────────┐
                 │                   │                    │
                 ▼                   ▼                    ▼
        tools/research/       tools/research/       Hasura :8080
        extract.mjs           venue-extract.mjs           │
        (launchpad only)      (venues)                    │
                 │                   │              ┌─────┴──────┐
                 │              ✗ NO CALLER         │            │
                 ▼                                  ▼            ▼
        tools/research.mjs                    api/ (Vercel)  apps/dashboard
        engine → hypotheses → stats           GraphQL proxy  React explorer
                 │                            + waitlist     + landing page
                 ▼
        tools/papertrade.mjs
        (launchpad only)
```

**Read that diagram for what is missing, not what is present.** The venue
extractor has no caller. There is no path from Base data to a research result.

---

## 2. Ingestion inventory

Four independent mechanisms acquire chain data. Two are Envio; two are
hand-rolled HTTP clients against the same HyperSync API, each with its own
retry loop, its own token-reading helper, and its own cursor table.

| # | Path | Impl | Language | Writes | Rows | Size |
|---|---|---|---|---|---|---|
| 1 | `indexers/envio` | Envio 3.2.1 | TypeScript | `public` (15 entities) | — | 10.1 GB |
| 2 | `indexers/venues/rh-v4` | Envio, generated | TS (generated) | `rh_v4` | 3.5M swaps | 2.9 GB |
| 2 | `indexers/venues/base-v4` | Envio, generated | TS (generated) | `base_v4` | 4.8M swaps | 3.2 GB |
| 2 | `indexers/venues/base-v3` | Envio, generated | TS (generated) | `base_v3` | 2.4M swaps | 2.2 GB |
| 2 | `indexers/venues/base-v2` | Envio, generated | TS (generated) | `base_v2` | 1,665 swaps | 838 MB |
| 3 | `tools/funding.mjs` | hand-rolled | **untyped .mjs** | `native_transfer`, `address_first_seen` | 1.83M / 40.8k | 724 MB |
| 4 | `tools/liquidity.mjs` | hand-rolled | **untyped .mjs** | `liquidity_event` | 2.62M | 1.4 GB |
| 5 | `tools/analytics.mjs` | SQL + Hasura | untyped .mjs | 5 matviews | **0 — never materialised** | 0 |

`funding.mjs:43` and `liquidity.mjs:40` each declare their own
`const HYPERSYNC = ... "https://4663.hypersync.xyz"`, their own bearer-token
reader, and their own backoff. That is two thirds of an indexer, written twice,
in a language with no types, sitting in `tools/`.

**Total database: ~19.2 GB across 5 schemas.**

### Rate-limit contention is architectural, not incidental

All four Envio instances plus both hand-rolled clients authenticate with **one
shared HyperSync token**, read by `tools/venue.mjs:50` out of
`indexers/envio/.env`. The free-tier limit is per token. Six consumers on one
quota is why the user's log is wall-to-wall
`WARN: HyperSync source is rate-limited` and why the launchpad indexer reported
`Backfill 49,482s slower due to your plan's rate limit`.

---

## 3. Duplicated systems

| Concept | Implementation A | Implementation B | Verdict |
|---|---|---|---|
| Native transfers | `NativeTransfer` Envio entity — **0 rows** | `native_transfer` tool table — **1,829,054 rows** | A is dead; the concept was silently reimplemented in `funding.mjs` |
| Timeline extraction | `extract.mjs` (694 lines, launchpad) | `venue-extract.mjs` (290 lines, venues) | Same output shape, two code paths, B has no caller |
| HyperSync client | `funding.mjs` | `liquidity.mjs` | Same API, same retry logic, copy-pasted |
| Infrastructure | `deploy/docker-compose.yml` — 5 containers | `envio dev` — spawns its own pg+hasura | Two definitions; only the second is running |
| Findings doc | `docs/FINDINGS.md` (119 lines) | `docs/research/FINDINGS.md` (1,023 lines) | Different content, same name, no cross-reference |
| Research spec | `docs/research/SPEC.md` | `docs/research/1.md` + `2.md` (2,077 lines) | 1.md/2.md explicitly superseded, still present |

---

## 4. Dead code and dead data — measured

| Item | Evidence |
|---|---|
| `raw_events` table | **0 rows.** Only reference in the repo is a rate-limit number in `deploy/harden-hasura.mjs:61` |
| `NativeTransfer` entity | **0 rows.** Declared in `schema.graphql`, has an `envio_history_` twin, never populated |
| `TokenHourData` | 49 MB. Read by **nothing** in `tools/`, `api/`, `apps/`, `queries/` |
| `LaunchpadDayData` | Read by **nothing** |
| `AuctionBidder` | 7.5 MB. Read by **nothing** |
| 5 materialised views | `pg_matviews` is **empty**. `analytics.sql` defines `token_window_stats`, `wallet_token_pnl`, `wallet_pnl`, `funding_edge`, `wallet_provenance`; none exist. `deploy/README.md` says the dashboard's Smart-money tab depends on them |
| `tools/rpc.py` | Referenced only by `docs/FINDINGS.md:5`, which points at `research/rpc.py` — a path that does not exist |
| `docs/research/1.md`, `2.md` | 2,077 lines, superseded by `SPEC.md` by its own header |
| CSP `indexer.example.com` | `vercel.json` ships a placeholder hostname in `connect-src` |

`tools/keccak.py` is **not** dead — `tools/verify.mjs:221` shells out to it via
`execFileSync("python3", ...)`. It is 6 lines and trivially replaceable with a
TypeScript keccak, but it is currently load-bearing.

---

## 5. The typing situation

| Layer | Lines | Language | Typechecked? |
|---|---|---|---|
| `indexers/envio/src` | 2,493 | TypeScript, `strict: true` | ✅ clean |
| `apps/dashboard/src` | 3,281 | TSX, `strict` + `noUnusedLocals` | ✅ clean |
| `api/` | ~900 | TypeScript, `strict: true` | ✅ clean |
| **`tools/` (research + paper trading)** | **9,889** | **untyped `.mjs`** | ❌ **excluded** |

Root `tsconfig.json` reads:

```json
"exclude": ["node_modules", "apps", "indexers", "tools"]
```

The 9,889 lines that constitute the **actual product** — timeline extraction,
feature construction, hypothesis evaluation, fill simulation, cost modelling,
statistics, and the paper-trading recorder — have zero type coverage and are
structurally excluded from every typecheck in the repo. The three layers that
*are* strictly typed are the three that matter least to the north star.

All three typechecks currently pass. That is not reassuring; it is a measure of
what they do not cover.

---

## 6. CI/CD

**There is no CI.** No `.github/` directory. Zero workflows. Nothing runs on
push, on PR, or on merge.

`npm test` resolves to `npm --prefix indexers/envio run test`, which is
`tsx scripts/test-pricing.ts` — a single pricing test inside the indexer.

`tools/research/selftest.mjs` (478 lines) is a real self-test of the research
engine and is **not wired into `npm test`**. It is reachable only as
`npm run research:selftest`.

This is the single most valuable asset in the repository and it runs on no
schedule. It was executed during this audit: **9/9 pass, exit 0, and it
requires no database** — meaning it is pure, fast, deterministic, and could
have been a CI gate from day one. See §8.

CD is one Vercel project (`vercel.json` → `tools/vercel-build.mjs` →
`apps/dashboard/dist`) plus an unrelated 5-container Hetzner stack in
`deploy/`. There is no staging. The Vercel CSP points at a placeholder host.

---

## 7. What does not serve the north star

The north star is: *find statistically defensible, executable, profitable edges
on Base, then paper-test and execute them.*

| Subsystem | Lines | Contribution to north star |
|---|---|---|
| `apps/dashboard/src/App.tsx` | 1,600+ | Launchpad explorer UI. Human browsing, not edge discovery |
| `apps/dashboard/src/Landing.tsx` | ~500 | Marketing landing page |
| `api/waitlist.ts` + `supabase/waitlist.sql` | ~130 | Email capture for poolstrade.dev |
| `api/_lib/graphql-proxy.ts` + `operations.ts` | 706 | Serves the explorer |
| `vercel.json`, `tools/vercel-build.mjs` | ~140 | Deploys the explorer |
| `queries/*.graphql` | 1,335 | Hand-written example queries |
| `deploy/` | ~400 | Hosts the explorer's backend |

That is roughly **4,800 lines plus a deployment pipeline** serving a product
that the stated mission does not include. None of it acquires data, discovers
an edge, validates one, or executes one.

---

## 8. What is genuinely good and must survive

This audit is not a case for a rewrite. Several things here are better than
what a from-scratch effort would produce in the same time.

**The bias protections are real and hard-won.** `extract.mjs:277 pinCeiling()`
pins a ceiling block and — critically — separately pins the *liquidity crawl
frontier*, because the out-of-band crawl lags the indexer and a launch beyond
the frontier has no liquidity events "because nobody looked, not because its LP
sat still." Any rule reading "no withdrawal" as bullish would otherwise fire on
every uncrawled launch and report a spectacular artifact. That class of bug is
found by getting burned, not by design review.

`engine.mjs` handles all five standard backtest lies explicitly: look-ahead
(prefix-only signals), survivorship (dead launches stay in the denominator),
overfitting (frozen train→holdout), fake sample size (resampling *tokens*, not
trades — "the top launch is a quarter of all trading"), and right-censoring
(positions past the sync frontier are excluded and counted, never exited at the
last print).

**`fills.mjs` (428 lines)** is a real Uniswap v4 tick-math fill simulator, not a
constant-slippage fudge. **`docs/research/REPLICATION.md`** pre-registers the
cross-venue protocol *before* Base data existed, with the correct warning that
`creator` off-launchpad is a different entity and a replication must be called
"pool-opener reputation" or it is overclaiming.

**`papertrade.mjs`** freezes every parameter and records rejected launches
alongside taken ones, so the filter's discrimination can be measured after the
fact rather than only its hit rate.

**`selftest.mjs` passes 9/9 and tests the right things.** Run during this audit:

```
PASS  spot price round-trips through sqrtPriceX96          (0.000 bps error)
PASS  instant round trip costs two fees, not two impacts   (entry impact 280 bps NOT charged)
PASS  price impact increases with size                     (35 → 80 → 280 → 1030 bps)
PASS  tick walk reproduces the in-range fill exactly
PASS  crossing into thinner liquidity fills worse          (181.9 vs 399.0 tokens)
PASS  fill is strictly after the trigger
PASS  horizon past the tape end is censored, not flat      (24h → CENSORED)
PASS  null control never reports TRADEABLE
PASS  smart-money label is point-in-time                   ($0 prior, then $49,900)
```

Every one of those is a test for a specific way a backtest lies. "Instant round
trip costs two fees, not two impacts" and "null control never reports
TRADEABLE" in particular are tests a team writes *after* being burned. This is
the strongest evidence in the repo that the research core deserves porting
rather than rewriting — and it needs no database, so it belongs in CI
unchanged.

Secrets hygiene is correct: only `.env.example` files are tracked.

---

## 9. The critical gap

**The venue schema cannot answer the north-star question.**

Generated venues have exactly two entities, `Pool` and `Swap`
(`venue.mjs:68 schemaFor()`). No token metadata, no decimals, no USD price, no
gas. `venue-extract.mjs` is honest about the consequences in its own header —
three deliberate approximations:

1. decimals assumed to be 18
2. size denominated in quote asset, not USD
3. only pools with a known quote asset are loaded

Those are fine for a **rank-based** question ("does reputation sort winners from
losers?") because AUC is invariant to monotone rescaling. They are **fatal** for
the question the mission actually asks — *"is there an exploitable edge after
fees, gas, slippage, capacity, and adverse selection?"* You cannot compute a net
return in dollars from a tape denominated in an unknown-decimal quote token with
no price feed. `venue-extract.mjs` says so directly: *"no net-return figure is
produced here."*

So the multi-venue work as it stands can answer *separability* on Base and
nothing about *profitability* on Base. Closing that gap requires token metadata
and a price path on Base — which is an ingestion change, not an analysis change.

Compounding it: **all research to date is Robinhood-only.** `research.mjs`,
`extract.mjs`, and `papertrade.mjs` are hardwired to the `public` schema. The
north star names Base as the execution universe. The one file that bridges to
Base has no caller.

---

## 10. Operational state at audit time

| | |
|---|---|
| Launchpad indexer (`indexers/envio`) | **Dead.** Process exited during the audit. Last processed block 31,829,077 vs chain tip 31,857,284 |
| 4 venue indexers | Running. rh-v4 32%, base-v4 59%, base-v3 19%, base-v2 23% |
| Paper trading | Reads a frozen tape; every tick correctly reports zeros |
| Snapshots | 1.9 GB local, gitignored. Most recent: `envio-2026-08-09T04-54-00-b31663468-before-restructure.dump` (1.8 GB) |

---

## 11. Risks, ranked

1. **No CI + untyped core.** The 9,889 lines that produce every alpha claim have
   no types and no automated test on merge. A silent regression in
   `outcomes.mjs` or `fills.mjs` would change every published number with
   nothing to catch it.
2. **Research results are not reproducible.** No dataset versioning. A result
   depends on whatever the ceiling block happened to be, the crawl frontier at
   the time, and uncommitted local DB state. `FINDINGS.md` numbers cannot be
   regenerated on demand today.
3. **One database, five schemas, six writers, no backup discipline.** A
   destructive migration has nothing but ad-hoc `snapshot.mjs` dumps between it
   and total loss.
4. **Shared rate-limit quota starves the live indexer.** The prospective paper
   trade — the only genuinely out-of-sample evidence — competes with backfills
   and loses.
5. **Venue data cannot support cost/capacity claims** (§9).
6. **The dashboard depends on materialized views that do not exist.**
7. **Single points of failure with no supervision.** The launchpad indexer died
   silently and nothing noticed; the paper trader kept reporting zeros as
   though that were a finding.

---

## 12. Proposed target shape (detail in TARGET_ARCHITECTURE.md)

```
packages/
  domain/        Block Token Pool Swap Liquidity MarketState Quote Trade — typed, venue-neutral
  ingest/        ONE HyperSync client. Venue adapters: v2 | v3 | v4 | launchpad-v4
  store/         schema + migrations + dataset versioning; raw / canonical / derived / research
  features/      as-of-correct feature construction
  research/      hypotheses, engine, stats, validation  (port of tools/research/*)
  sim/           fills, costs, capacity ladder          (port of fills.mjs + outcomes.mjs)
  paper/         prospective recorder                   (port of papertrade.mjs)
apps/
  cli/           ingest | research | paper | reindex | verify
```

Headline moves, with the reasoning already established above:

- **KEEP, port to typed TS:** `research/*`, `fills.mjs`, `outcomes.mjs`,
  `papertrade.mjs`. The logic is good; the language is the problem.
- **MERGE:** `extract.mjs` + `venue-extract.mjs` → one loader behind a venue
  adapter. `funding.mjs` + `liquidity.mjs` → one typed HyperSync client.
- **MERGE:** 5 Envio projects → 1 parameterised project, N configs.
- **DELETE:** `raw_events`, `NativeTransfer`, `TokenHourData`,
  `LaunchpadDayData`, `AuctionBidder`, `rpc.py`, `docs/research/1.md`, `2.md`.
- **ARCHIVE (decision required):** the entire product surface — dashboard,
  landing, waitlist, Supabase, Vercel, `api/`, `queries/`. It does not serve the
  north star, but deleting it discards a working deployed product.
- **BUILD:** CI from zero. Token metadata + price path for Base, without which
  no Base profitability claim is possible.
