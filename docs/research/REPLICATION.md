# Cross-venue replication protocol

**Status:** pre-registered 2026-08-09, before any Base data existed.
**Companion:** `FINDINGS.md` §9–12 (the result being replicated), `SPEC.md`.

The launchpad found that entity reputation — creator, funder, early buyer —
carries information about which launches spike. Every number behind that is
retrospective and comes from **one venue**. Waiting for prospective Robinhood
launches is slow, so this runs the independent question in parallel:

> Does the signal exist because token launches work a certain way, or because
> the Robinhood launchpad does?

That is a better question than "get more observations", and it is the reason to
index Base rather than to pool more data.

---

## 0. The frozen feature set

The same definitions, unchanged, on every venue. Anything discovered on Base
that was not registered here is a new hypothesis and counts against the budget.

| feature | definition |
| --- | --- |
| `creatorRate` | prior wins / prior launches, chronological |
| `creatorRateShrunk` | `(wins + 0.10·5) / (launches + 5)` |
| `creatorPriorLaunches` | count, chronological |
| `best3BuyerRate` | max prior win rate over the first 3 distinct buyers |
| `smartMoneyShareUsd` | share of early USD from wallets ≥ 34% prior win rate |
| `earlyUsd` | raw early USD (the control `smartMoneyShareUsd` must beat) |
| `funderBestWinRate` | best prior win rate among funders of creator/early buyers |
| `NULL_control` | hash of the pool id |

Reputation is credited only from launches whose label window closed **strictly
before** the current launch's first swap. That constraint is what makes any of
this meaningful and it does not relax on any venue.

---

## 1. Four corrections the naive version of this plan gets wrong

### 1.1 `creator` is not the same entity off the launchpad

The launchpad has a first-class creator: `tx.from` on `TokenCreated`, the
address that pressed the button. **Uniswap V2/V3/V4 have no such concept.**
Anyone can deploy a token; anyone can open a pool for it; they need not be the
same person, and the pool opener is frequently a router or an aggregator rather
than the project.

Each venue therefore declares a `creatorRole` in `venues.config.mjs`:

| venue | creatorRole |
| --- | --- |
| rh-launchpad | `launchpad-caller` |
| base-v4 | `pool-initializer` |
| base-v3 | `pool-deployer` |
| base-v2 | `pair-deployer` |

If the signal replicates on Base, the honest claim is **"pool-opener reputation
replicates"** — related to, but weaker than, the launchpad result. A replication
report that says "creator reputation replicates" without this qualifier is
overclaiming.

### 1.2 The label is not comparable across venues, so hold the base rate fixed

The current label is `peak > +50% within 1h of the observation window closing`.
That was calibrated to a launchpad where tokens go live and resolve in minutes.
On Base V2 a pool can sit dormant for months; on V3 the population includes
every stablecoin pair on the chain. The base rate will differ by an order of
magnitude, and **AUCs computed on wildly different base rates are not
comparable** — a feature can look stronger purely because winners are rarer.

So each venue reports **two** labels:

1. **Base-rate-matched (primary).** Pick the peak threshold per venue so that
   ~10% of launches are winners, matching the launchpad. This is what the
   cross-venue AUC table compares.
2. **Fixed +50% (secondary).** Reported alongside, so the raw difference in how
   violent each venue is stays visible rather than being normalised away.

If the two disagree about whether something replicated, the disagreement is the
finding and both get reported.

### 1.3 Time-window controls must be per venue

Base V3 has years of history; the launchpad has weeks. The within-time control
(`AUC computed inside launch-time deciles, then pooled`) is what caught the
AUCTION regime artifact in §8.2, and it must be recomputed **per venue** against
that venue's own timeline. A global time split across venues would confound
"which venue" with "which period".

### 1.4 V2 is separability-only

Constant-product is not concentrated liquidity. The v4 tick-math fill simulator
— the thing validated at 0 bps against 245k real swaps — **does not transfer**.
Price is `reserve1/reserve0` and impact follows `x·y=k`.

So base-v2 answers "does entity reputation predict winners" (AUC) and produces
**no net-return figure at all** until it has its own validated cost model.
Quoting a v2 return next to a v4 return would be comparing two different
arithmetic systems.

---

## 2. Do not pool the venues

Base V3 alone will dwarf the launchpad in row count. Pooling lets the largest
venue decide the answer while looking like a bigger sample.

The output is a table, not a number:

```
                    creator    best3Buyer   funder    NULL
rh-launchpad          0.766       0.634      0.746    0.457
base-v4                 ?           ?          ?        ?
base-v3                 ?           ?          ?        ?
base-v2                 ?           ?          ?        ?
```

Pooled estimates, if ever produced, come later and carry venue fixed effects.

---

## 3. The replication criterion, decided now

Fixing this before seeing Base numbers is the point — otherwise "did it
replicate" becomes a judgment call made after looking.

A feature **replicates on a venue** when all of these hold on that venue's
holdout, under the base-rate-matched label:

```
AUC bootstrap CI excludes 0.50
same direction as the launchpad result
within-time control holds (AUC does not collapse toward 0.50 inside deciles)
NULL_control CI includes 0.50 on that venue
>= 200 labelled launches
```

Outcomes and what each would mean:

| pattern | reading |
| --- | --- |
| replicates on all venues | the mechanism is about token launches generally |
| launchpad + v4 only | venue-structural — tied to how v4/launchpads work |
| launchpad only | Robinhood-specific; the original result stands but does not generalise |
| **nowhere, including launchpad on fresh data** | the original was a regime artifact |
| **everywhere including base-v2 with identical strength** | suspicious — see §4 |

### 3.1 One thing that would falsify the whole approach

If `NULL_control` clears 0.50 on any venue, that venue's pipeline is broken and
its results are void. This has already caught two real bugs (the `origin`
collapse in §10.6, the `n3Reached` confound in §11.2) and it is the cheapest
check available.

---

## 4. The negative control

A signal that replicates *everywhere with equal strength*, including on venues
where the mechanism has no reason to apply, is more likely a methodological
artifact than a discovery. Two specific traps this guards against:

- **Survivorship through pool creation.** On raw AMMs, a "pool opener with prior
  wins" may simply be an address that opens many pools, and opening many pools
  correlates with being a bot that opens pools for tokens already trending. That
  is `n3Reached` (§11.2) wearing a different hat.
- **Chronology bugs.** Reputation that leaks future outcomes produces strong
  AUC on any dataset. Identical strength across structurally different venues is
  a symptom worth taking seriously.

Concretely: `creatorPriorLaunches` came back **inverted** on the launchpad
(AUC 0.409 — frequent creators do worse). If it comes back *positive* on Base,
that is not a replication, it is a sign the entity being measured is different,
and §1.1 predicts exactly that.

---

## 5. Running it

```bash
npm run venue:list          # what exists, what is built
npm run venue:generate      # materialise all managed venues
node tools/venue.mjs start base-v4
npm run venue:status        # rows and head block per venue
```

Every venue writes to its own Postgres schema in the container the launchpad
already uses. The launchpad owns `public` and nothing here can write to it.

**Order of work:** base-v4 first — it is the same AMM as the launchpad, so the
fill simulator and every cost figure transfer unchanged, making it the cleanest
test of §1.1's question. V3 next for depth. V2 last, and separability only.

---

## 6. What this does not do

It does not make the launchpad result prospective. That still requires the paper
recorder accumulating forward launches, and no amount of Base history
substitutes for it — historical replication and prospective validation answer
different questions:

- **Base replication:** does this structure exist elsewhere?
- **Prospective Robinhood:** does it keep working after we froze it?

Both are needed. Neither is sufficient.
