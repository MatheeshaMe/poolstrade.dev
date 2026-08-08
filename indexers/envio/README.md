# Envio HyperIndex — Uniswap Launchpad (Robinhood Chain 4663)

A second, independent indexer producing the same dataset as the Goldsky
subgraph in the repo root. **The subgraph is untouched.** Both run; a diff
script compares them.

Two implementations of one dataset are only worth the cost if something
actually compares them, so `npm run crosscheck` does — and exits non-zero on
disagreement.

---

## Why a second indexer

**Speed.** HyperSync serves chain 4663 natively. Measured over the same 120s
wall-clock window, both mid-backfill from the same start block (4,727,385):

| | data source | blocks/min | at block |
| --- | --- | --- | --- |
| Goldsky subgraph | RPC-driven | **2k** | ~9.93M |
| Envio HyperIndex | HyperSync | **117k** | ~7.50M |

Envio also reported 1,688 events/sec sustained during that window.

Read that table with one caveat: the two were in different block ranges, and
event density is wildly uneven on this chain, so this is not a controlled
benchmark. It is still the honest shape of the problem. Both indexers started at
the same block; Goldsky opened at roughly 500k blocks/min and collapsed to 2k as
it reached the swap-dense region — there are ~36M swaps to grind through, and
graph-node processes them one `eth_call`-shaped step at a time. Envio held six
figures per minute through the same kind of territory.

Cold sync to head is the difference between most of a day and roughly an hour.

**Correctness.** The more valuable half. A single indexer is self-consistent by
construction — it agrees with itself no matter how wrong it is. Two independent
implementations, written against the same verified ABIs but different runtimes
(AssemblyScript/graph-node vs TypeScript/Postgres), disagree loudly when either
has a bug. The `decimals`-coerced-to-zero bug in the subgraph was exactly the
class of defect that never throws and never shows up in a single-indexer test:
it just makes every price wrong by 10^18. The crosscheck asserts on it directly.

---

## Security

The HyperSync API token is a credential. It is handled as one.

- `.env` holds the real token, is `chmod 600`, and is gitignored.
- `.env.example` is committed and contains no values.
- The token is read from `ENVIO_API_TOKEN` at runtime; it appears in no
  committed file, no config, and no log. Verified with `git check-ignore` and a
  `git grep` for the token value across all tracked files.
- `envio` requires the `ENVIO_` prefix on its variables, so nothing else in the
  environment is silently consumed.

**Rotate this token.** It was shared in a chat transcript to get set up. Treat
anything that has travelled through a chat log, a ticket, or a screenshot as
compromised regardless of who saw it — mint a fresh one at
[envio.dev/app/api-tokens](https://envio.dev/app/api-tokens) and replace the
value in `.env`. Nothing else needs to change.

For anything exposed beyond localhost:

- The local stack runs Hasura on `:8080` with **no admin secret** — that is fine
  for a laptop and unacceptable on a routable address. Set `ENVIO_HASURA=false`
  to drop Hasura entirely, or put an admin secret on it before it leaves the
  machine.
- Postgres on `:5433` likewise binds locally for development only.
- The RPC in `ENVIO_RPC_URL` is used solely by the metadata Effect. It is a
  public endpoint and carries no credential.

---

## Run it

Requires Docker (Postgres + Hasura) and Node >= 22 — envio globs the handlers
directory with `fs.promises.glob`, which does not exist before 22.

```bash
cp .env.example .env
```

Put your token in `.env`, then from the repo root:

```bash
npm run setup && npm run envio:dev
```

That runs codegen, starts Postgres and Hasura in Docker, and begins indexing.
GraphQL lands on `http://localhost:8080/v1/graphql`.

| command | effect | destroys data? |
| --- | --- | --- |
| `npm run envio:dev` | start / resume from the last checkpoint | no |
| `npm run envio:stop` | stop the indexer process only | **no** |
| `npm run envio:reset` | re-sync from the start block (`envio dev -r`) | yes |
| `npm run envio:clean` | `envio stop` — drops the DB, tears down Docker | **yes** |
| `npm run crosscheck` | diff against the deployed subgraph | no |
| `npm test` | pricing regression tests | no |

`stop` and `clean` are deliberately different commands. Envio's own `envio stop`
**deletes the database** despite the name, so it is exposed as `clean`;
`npm run envio:stop` just ends the process and leaves every indexed row in
place, so `dev` picks up where it left off.

`envio reset` is what you need after a config change envio calls incompatible —
it refuses to resume and tells you so explicitly.

### Snapshots

Any edit to `schema.graphql` or `config.yaml` changes the stored config hash, so
the next `dev` is a reset in practice: the whole history is re-indexed from
`start_block`. With the wildcard ERC-20 `Transfer` handler that is ~25M blocks
and most of a day. A dump is seconds.

```bash
npm run snapshot            # pg_dump the whole DB → snapshots/ (gitignored)
npm run snapshot -- at-head # ...with a label in the filename
npm run snapshot:list       # what exists, and how far synced each one was
npm run snapshot:restore -- <file> --yes
```

Take one when the indexer reaches the head, and again before touching the schema.
The dump includes `envio_chains`, so a restore resumes from that checkpoint
rather than re-indexing. `restore` refuses while an indexer holds port 9898 —
stop it first — and the derived analytics views are not part of the restore, so
follow it with `npm run analytics:apply`.

### If the port is already in use

```
ERROR  Port 9898 is already in use
```

means an indexer is still running — almost always one you started earlier and
backgrounded. `npm run envio:stop` clears it (it kills by port *and* by process
name, then verifies the port is actually free). To run two indexers side by
side instead, give the second one its own port and Postgres schema:

```bash
ENVIO_INDEXER_PORT=9899 ENVIO_PG_SCHEMA=envio_alt npm run envio:dev
```

Diff against the deployed subgraph:

```bash
npm run crosscheck
```

It compares only rows *settled* in both indexers — entities whose last mutation
was at or before `min(head_goldsky, head_envio)`. Comparing current state across
two different sync heights would report progress as if it were corruption.

---

## Two traps worth knowing

Both cost real time here, and neither produces an error that points at the cause.

**1. `handlers` is a directory, not a file.** envio globs
`./<handlers>/**/*.{js,mjs,ts}`. Point it at `./src/handlers.ts` and the glob
matches nothing, zero handlers register, and it dies with:

```
Invalid configuration: Nothing to fetch on chain 4663. addresses=2, eventConfigs=0
```

which reads like a contract-address problem. The handler file must live *inside*
`src/handlers/`; shared modules stay in `src/` so they are not swept up as
handler files.

**2. `Global` is a reserved type name.** `envio` exports
`export interface Global {}` as its own module-augmentation anchor. An entity
named `Global` collides with it, resolves to the empty interface, and every
field access fails to compile with `Property 'totalLaunches' does not exist`.
The entity here is `GlobalStats`; the subgraph's equivalent is `Global`, and
`crosscheck.mjs` maps between the two.

**3. `BigDecimal` multiplication is exact and unbounded.** This one actually
stalled the indexer, and it is the sharpest difference between the two runtimes.

`bignumber.js` honours `DECIMAL_PLACES` on division and sqrt, but multiplication
is exact — the result keeps every digit. Tick math exponentiates by squaring, so
each `b.times(b)` *doubles* the digit count:

```
squaring  4:        578 digits
squaring  8:      9,218 digits
squaring 12:    147,458 digits
squaring 14:    589,826 digits
squaring 18:  ~150,000,000 digits
```

A tick range near ±200,000 needs ~18 squarings. The indexer pinned a core at
98.5% CPU and stopped advancing — **no error, no log line, no crash**. It simply
never finished the batch. It had already indexed 8.7M blocks before hitting a
pool wide enough to trigger it.

The identical algorithm is safe in the subgraph: graph-node's `BigDecimal`
truncates to 34 significant digits on *every* operation, so it can never grow.
Porting the math verbatim is what introduced the bug. `src/pricing.ts` now caps
precision after each multiplication, and `npm test` asserts both that the result
is unchanged (UNICORN still reconstructs to exactly 1e9 tokens and 0 ETH) and
that `sqrtRatioAtTick` returns in single-digit milliseconds.

**4. Two copies of React crash the terminal UI.** envio pins `react` to an exact
version for its Ink TUI, but `react-reconciler` and `ink` resolve a newer 19.x
from the hoisted tree. Ink's hooks then come from one copy and the reconciler's
dispatcher from the other:

```
Invalid hook call. Hooks can only be called inside of the body of a function component.
ERROR  Cannot read properties of null (reading 'useState')
```

Indexing itself is unaffected — only the TUI dies — so it is easy to mistake for
a cosmetic glitch while the process is actually torn down. `package.json` pins a
single copy:

```json
"overrides": { "react": "19.2.5" }
```

Check it stayed deduped with `npm ls react` — more than one entry means the TUI
will crash again.

A fifth, cheaper one: preload optimization runs every handler **twice**. Entity
writes are discarded during the preload pass so counters are safe, but a raw
`fetch` or RPC call in a handler body would fire twice per event. All external
calls here go through the Effect API (`src/effects.ts`), which is memoized,
batched, deduplicated and cached across restarts.

## Tests

```bash
npm test
```

Pricing regression tests pinned to values verified on-chain and already
reproduced by the subgraph: the ETH/USDG reference price ($1869.26 against the
explorer's $1869.87), the tick-math identity `sqrtRatioAtTick(t)^2 == 1.0001^t`,
a bound on how long that call may take, and the UNICORN initial-liquidity
reconstruction.

---

## Layout

```
config.yaml            6 contracts, 4 of them wildcard; explicit HyperSync URL
schema.graphql         same entities as ../goldsky/schema.graphql (Global->GlobalStats)
src/handlers/index.ts  all event handlers — must live in this directory
src/constants.ts       addresses, quote currencies, pinned ETH/USD ref pools
src/pricing.ts         sqrtPriceX96 math + tick math for initial liquidity
src/effects.ts         token metadata via viem, batched through the Effect API
src/entities.ts        get-or-create helpers, day/hour rollups, raw event log
src/context.ts         structural type for the handler context
scripts/crosscheck.mjs diff vs the Goldsky subgraph; non-zero exit on mismatch
```

The design decisions — wildcard strategy matching, `creator` from `tx.from`,
poolId-pinned price feed, tick-math liquidity reconstruction — are identical to
the subgraph and explained in `../../README.md`. They are not restated here; if the
two ever diverge, the subgraph README is the source of truth and the crosscheck
is what tells you it happened.

## Deploying

`envio dev` is for local work. For hosted deployment, connect the repo at
[envio.dev](https://envio.dev) — Envio Cloud builds from `config.yaml` and takes
`ENVIO_API_TOKEN` from its own secret store, not from `.env`. Self-hosting is
the same image plus your own Postgres; set `ENVIO_PG_*` and put an admin secret
on Hasura.
