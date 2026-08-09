# Base alpha platform

**North star:** find statistically defensible, executable, profitable trading
edges in newly launched and actively traded tokens on Base and Robinhood Chain,
then paper-test them across every venue in parallel and eventually execute them
on-chain.

The question every part of this repo exists to answer:

> Is there an exploitable edge here **after** fees, gas, slippage, capacity,
> adverse selection, and realistic execution constraints?

**What this is not.** Not a blockchain data platform, not a dashboard, not an
explorer. Infrastructure here earns its place by contributing to one of: acquire
trustworthy data, reconstruct the market correctly, discover an edge, validate
it without bias, price its capacity, paper trade it, execute it. Anything else
was deleted — see `docs/CURRENT_ARCHITECTURE.md`.

---

## Where do I start?

| I want to… | Go to |
|---|---|
| Add a new venue | `packages/domain/src/venues.ts`, then `npm run generate` |
| Add a new hypothesis | `tools/research/hypotheses.mjs` |
| Change swap reconstruction | `packages/ingest/src/generate.ts` → regenerate → reindex |
| Change pool/fill math | `tools/research/fills.mjs` (covered by `npm run selftest`) |
| Change the cost model | `tools/research/outcomes.mjs` |
| Add a feature | `tools/research/features.mjs` (bins) or `entities.mjs` (reputation) |
| Run historical research | `npm run research` |
| Run paper trading | `npm run paper` |
| Reindex a venue | `npm run generate && npm run ingest <venue>` |
| See what data exists | `npm run status` |
| Run everything CI runs | `npm run ci` |

---

## Quickstart

```bash
npm run setup          # install root + launchpad indexer deps
npm run status         # what is indexed, per venue
npm run ci             # typecheck + self-tests
```

Two data sources run independently:

```bash
npm run launchpad:dev  # Robinhood launchpad → `public` schema (live, prospective)
npm run ingest:all     # Base v2/v3/v4 + rh-v4 → own schemas (backfill)
npm run ingest:log     # watch backfill progress
npm run ingest:stop    # stop all venue indexers
```

Then:

```bash
npm run research       # backtest hypotheses
npm run paper          # prospective recorder, polls every 30s
npm run paper:report   # taken vs rejected, by strategy
```

---

## Layout

```
packages/
  domain/      typed venue registry + canonical types. No I/O.
  ingest/      venue indexer generator (config, schema, handlers)
apps/
  cli/         status | generate | ingest
indexers/
  envio/       the Robinhood launchpad indexer (owns `public`)
  venues/      GENERATED — do not hand-edit; edit packages/ingest
tools/
  research/    engine, hypotheses, features, stats, fills, self-test
  papertrade   prospective recorder
docs/          architecture, data inventory, research findings
```

---

## The safety model

Everything writes to **one Postgres**, isolated by schema. The launchpad owns
`public`; every generated venue owns its own.

Two rules keep that safe, and both are enforced in code, not by convention:

1. `generate` refuses any venue whose schema is `public`.
2. Venues run with **`envio start`, never `envio dev`.** `dev` manages Docker
   and deletes the database for its directory — running it against a venue
   would destroy the launchpad dataset in the same container.

Before any destructive migration, back up and record what exists:

```bash
npm run snapshot
```

`docs/DATA_INVENTORY.md` is the standing record of row counts, block ranges,
and crawl cursors.

---

## Known gaps

Stated plainly, because a platform that hides its limits produces confident
wrong answers.

**Token decimals are missing on Base venues.** The indexer no longer fetches
them: a cached eth_call effect broke twice — Envio's effect-cache bookkeeping
is not schema-isolated (base-v4 startup queried base_v2's cache table and
crashed), and public Base RPC returned decimals for 4 of 690 tokens. Metadata
now belongs in a shared `token_metadata` table filled by a separate resumable
pass. **That pass is not written yet.** Until it is, Base analysis is
rank-based only (AUC is invariant to scale) and **no Base net-return figure is
valid.**

**The research engine is still untyped `.mjs`.** ~9,900 lines. It is good code
— `npm run selftest` proves nine specific ways a backtest can lie are handled —
but it is not yet ported to TypeScript, and `tsc` does not cover it. Port it
module by module against the differential-validation gate in
`docs/TARGET_ARCHITECTURE.md` §6, never wholesale.

**Research is Robinhood-only end to end.** `research.mjs` and `papertrade.mjs`
read the `public` schema directly. The venue-agnostic runner that would let one
hypothesis run across v2/v3/v4/launchpad in parallel does not exist yet; that
is the single highest-value piece of remaining work.

**Snapshots live on the same disk as the database.** Not disaster recovery.

---

## Documents

| File | Purpose |
|---|---|
| `docs/CURRENT_ARCHITECTURE.md` | Forensic audit of what was here, measured |
| `docs/TARGET_ARCHITECTURE.md` | Target design, disposition per subsystem, project laws |
| `docs/DATA_INVENTORY.md` | Datasets, counts, block ranges, backups |
| `docs/research/SPEC.md` | The research plan |
| `docs/research/FINDINGS.md` | Results from the corrected engine |
| `docs/research/GROUND_TRUTH.md` | Measurements, not assumptions |
| `docs/research/REPLICATION.md` | Pre-registered cross-venue protocol |
| `docs/research/REVIEW.md` | Adversarial review of the original plan |
