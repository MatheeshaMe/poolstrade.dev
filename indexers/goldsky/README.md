# Goldsky subgraph — Uniswap Launchpad (Robinhood Chain 4663)

The reference implementation. The Envio indexer in `../envio` reproduces this
same dataset independently, and `npm run crosscheck` diffs the two.

Everything about *why* this is shaped the way it is — addressless data sources,
`creator` from `tx.from`, the poolId-pinned price feed, tick-math liquidity
reconstruction — is in the [root README](../../README.md). This file is just the
operational surface.

Run all commands from the repo root; this is an npm workspace.

```bash
npm run subgraph:build
```

```bash
npm run login -w indexers/goldsky
```

```bash
npm run subgraph:deploy
```

The deployed version comes from the `version` field in this package's
`package.json` (currently `1.0.2`). Bump it and `deploy`, `logs` and `status`
all follow. Deploy applies `--tag live`, so consumers hold one stable URL:

```
https://api.goldsky.com/api/public/<project>/subgraphs/uniswap-launchpad-rh/live/gn
```

Then check it, in this order:

```bash
npm run subgraph:status
```

**Read `Status:`.** A subgraph that dies on its first block still reports
`(Active)` and still serves GraphQL — it just serves nothing. `healthy` vs
`failed` is the field that matters.

```bash
npm run subgraph:validate -- <endpoint>
```

`scripts/validate.mjs` recomputes expected counts from raw `eth_getLogs` at the
subgraph's own head block and spot-checks a known launch down to its
reconstructed initial liquidity. Non-zero exit on mismatch.

## Layout

```
subgraph.yaml          6 data sources; TokenFactory, LaunchStrategy,
                       AuctionFactory and ContinuousClearingAuction carry no
                       address and match by event signature
schema.graphql         13 entities; immutable where append-only
abis/                  7 ABIs — 5 verbatim from verified contracts, 2
                       reconstructed from live log topics
src/                   mappings, one file per data source
scripts/validate.mjs   validates a deployment against raw chain logs
```

`generated/` and `build/` are produced by `graph codegen` / `graph build` and
are gitignored, so `build` runs codegen first — a fresh clone has neither.
