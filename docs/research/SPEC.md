# Meme-coin alpha engine — complete project specification

**Chain:** Robinhood Chain (4663), Uniswap v4 launchpad
**Status of this document:** the implementable plan. Supersedes `1.md` and `2.md`.
**Companion:** `REVIEW.md` (why most of the original plan was cut).

Every number in this document was measured from the Envio Postgres, not assumed.
Measurements were taken 2026-08-07 while the indexer was ~30% synced
(332 launches, 66 traded, 230k swaps). **They will move as the sync completes.**
Re-measure before trusting them; the procedure for doing so is Part XI, M0.

---

# Part 0 — What this project is, in one page

## The business question

> Given a launch pool at time `t`, is there a rule that (a) predicts a move
> larger than the cost of taking it, and (b) at a size worth taking?

Two questions, not one. They must be measured separately and reported together:

```
       SIGNAL                          CAPACITY
  "does it predict?"            "how much fits through the door?"
          │                                  │
          └──────────────┬───────────────────┘
                         ▼
              net EV(size | pool state)
                         │
                         ▼
              tradeable? at what clip?
```

A signal with +20% edge and $5 capacity is a hobby. A signal with +6% edge and
$1,000 capacity is a business. The engine's job is to tell them apart.

## What success looks like

One rule, pre-registered, that on **out-of-sample launches** shows:

- positive **median** net return (not mean — see Part VIII),
- across **≥ 15 distinct tokens**,
- at a size ≥ **$25**,
- after the full cost model of Part II,
- beating both a timing control and a momentum control.

That is the entire goal. One rule. Not a platform, not a dashboard, not a
feature store.

## What this project is not

Not a screener, not a "smart money" tracker, not a general research platform,
not a machine-learning pipeline. The dataset is 230k swaps and ~66 traded
tokens; it fits in memory on a laptop. Any architecture larger than that is
procrastination.

---

# Part I — Ground truth

Measure these again after full sync. They are the parameters of everything else.

## I.1 The chain

| property | value | consequence |
| --- | --- | --- |
| block time | ~0.1s (10 blocks/sec) | ordering is fine-grained |
| **block timestamp resolution** | **1 second** | **1.93 blocks share each timestamp (max 10)** |
| ordering key | `(blockNumber, logIndex)` | the only true event order |
| mempool / sequencer feed | **not available** | no pre-confirmation information |
| tx receipts / gas | **not indexed** | gas must be a constant |

**Implication that kills a whole research programme:** there is no clock in this
dataset finer than one second. Alpha-decay curves at 100ms/250ms/500ms are not
"hard" — they are *undefined*. Sub-second research is out of scope permanently
unless a mempool feed is added.

The finest **honest** resolutions are:
- **event-level**, ordered by `(block, logIndex)` — for sequence questions
- **10s / 30s / 60s bins** — for rate questions

1s and 5s bins are mostly empty (3.3 swaps per active second chain-wide) and are
banned by this spec.

## I.2 The population

| fact | value |
| --- | --- |
| launch rate | **22.5 / day** |
| launches that ever trade | **~20%** (66 of 332) |
| **tradeable launches per day** | **~4.5** |
| auctions with any bid | 140 |
| auctions with > $250 net demand | 35 |
| auctions that migrate to a live pool | **17.6%** |
| largest auction ever committed | **$6,137** |
| last bid → first pool swap | p25 31s, **p50 52s**, p75 179s |
| tradeable → first swap | p25 9 blocks, **p50 18 blocks (~1.8s)** |

## I.3 Concentration — the statistical fact that governs sample size

| fact | value |
| --- | --- |
| top 2 launches' share of all swaps | **68%** |
| top 9 launches' share | **~96%** |
| first-hour volume, p25 / p50 / p75 / p90 | $55 / $1,188 / $30,055 / **$223,804** |
| **effective independent sample** | **~10 tokens** |

**You do not have n = 230,000. You have n ≈ 10.** Every statistic in this project
must be computed by resampling *tokens*, never trades. This single rule prevents
more self-deception than everything else in this document combined.

## I.4 The return distribution

Unconditional, entering at first_swap + 5m, exiting at +1h, across traded
launches:

| stat | value |
| --- | --- |
| median | **0.0%** |
| p25 | **−48.3%** |
| p75 | +7.9% |
| mean | **+854%** (one token) |

Consequences, both binding:

1. **The mean is uninformative and its bootstrap CI is miscalibrated.** Judge on
   median and winsorised mean. Never gate a decision on a CI of the raw mean.
2. **The mass is in the left tail.** A filter that avoids the p25 is worth more
   than a signal that catches the p75. This is why Part VII ranks the exit and
   filter hypotheses above the entry hypotheses.

## I.5 Regime warning

Every launch currently in range is `AUCTION` path — **zero `INSTANT` launches**,
though 828 exist at head. And `pools.trade` is still a pre-launch page: this
entire dataset predates the launchpad's public front end. Thresholds fit today
may not transfer. Treat any result as provisional until it survives a cohort
drawn from after the sync completes.

---

# Part II — The cost and capacity model

**This is the most important part of the document. Build it first. Nothing else
is interpretable until it exists.**

## II.1 The three costs

| cost | measured | scales with size? |
| --- | --- | --- |
| **pool fee** | **163 bps per side** median (`Swap.fee`, actual paid) | **no — scale-invariant** |
| **price impact** | **204 bps** for a $75–150 trade (p25 82, p75 451) | **yes — roughly linear, then convex** |
| gas | ~$0.01/tx, **$0.02 round trip** | no — fixed dollars |

Two traps, both currently live in `tools/research/`:

- **`Pool.fee` is the static initialize fee and is wrong.** These are dynamic-fee
  hooks. Static 10000 → actually paid 16306. Static 3000 → actually paid 7716.
  **Always take the fee from the fill swap's own `Swap.fee` field.**
- **150 bps flat slippage understates impact by ~35% at the median and by 3× in
  the p75 pool.** Impact is a function of pool state and size; it cannot be a
  constant.

## II.2 The hurdle curve

```
hurdle(size) = 2·fee_bps                       # scale-invariant floor
             + (gas_rt_usd / size) · 10⁴       # dominates at small size
             + 2 · impact_coef · size          # dominates at large size
```

With median-pool parameters (`fee = 163 bps/side`, `gas_rt = $0.02`,
`impact_coef = 2.04 bps per $1`):

| size | $1 | $5 | **$7** | $10 | $25 | $50 | $100 | $250 | $500 | $1000 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| hurdle | 5.3% | 3.9% | **3.8%** | 3.9% | 4.4% | 5.3% | **7.4%** | 13.5% | 23.7% | 44% |

**Optimal clip:** `size* = √(gas_rt_usd·10⁴ / (2·impact_coef))` ≈ **$7** in the
median pool, ≈ **$32** in a top-decile pool.

Three conclusions that should change how you spend your time:

1. **Going smaller does not save you.** Below ~$7, fixed gas eats the saving. The
   idea that "$1 trades face a 2% hurdle" is false — they face 5.3%.
2. **There is a hard floor of 3.26%** (the round-trip fee) at *every* size in a
   median pool. No sizing policy escapes it.
3. **Therefore fee tier is worth more than any signal.** The 3000-static tier
   pays 77 bps/side → floor drops to 1.54%, hurdle minimum ~1.7%. That is a 2×
   better business obtained by *filtering*, before you predict anything. Fee tier
   is known at pool-init time, is point-in-time, and costs nothing to compute.
   **Make it the first filter in the engine.**

## II.3 Capacity is a point-in-time feature, not a backtest output

`max_size` is computable at trigger time from pool state alone
(`sqrtPriceX96`, `liquidity`, `tick`, `fee`). It requires no future data.
So it is a **feature**, usable as a live filter — not merely a post-hoc report.

Definitions (pick one, freeze it, and use it everywhere):

```
size_max(t)   = largest size where predicted round-trip cost ≤ cost_ceiling
                (cost_ceiling default: 500 bps)
size_star(t)  = argmin over the ladder of hurdle(size)          # cheapest clip
size_edge(t)  = largest size where expected_gross_edge − hurdle(size) ≥ 0
```

Reality check on what the market itself absorbs: **the median traded token's own
90th-percentile swap is $87.** At $100 you are the largest trade in the pool. At
$250 you are trading a size no one there has ever traded.

## II.4 Exit capacity is the binding constraint

Entry capacity is measured against a pool you chose to enter. **Exit capacity is
measured against a pool that may have lost half its liquidity, in a token
falling 48%, with nobody bidding.** The ladder must simulate the exit against
**pool state at exit time**, never at entry time.

Rule: `deployable_size = min(entry_capacity(t_entry), exit_capacity(t_exit))`,
and the backtest must report how often `exit_capacity < entry_capacity`. If that
number is high, the capacity curve computed at entry is a fantasy.

## II.5 The size ladder

Standard ladder, frozen:

```
$1, $5, $10, $25, $50, $100, $250, $500, $1000
```

Every trigger is simulated at **every rung**. The output is a capacity curve:

```
H12 — median net return by size
$1    ████████████████  +12.8%
$5    ███████████████   +11.9%
$10   █████████████     +10.7%
$25   ███████████        +8.4%
$50   ███████            +5.2%
$100  ███                +2.1%
$250  ░                  −1.8%
$500  ░                  −9.4%
                 capacity ≈ $50–100
```

**Discipline (non-negotiable):** the ladder is a **reporting** dimension, not a
search dimension. 9 sizes × 7 horizons × 10 hypotheses = 630 cells; picking the
best cell manufactures alpha out of nothing. Therefore:

- **$100 is the single pre-registered benchmark size.** All cross-hypothesis
  comparison and all go/no-go decisions are read off the $100 column (or $25 for
  explicitly small-cap rules, declared in advance).
- The rest of the ladder characterises capacity — it does not select winners.
- The sizing *policy* (Part X) must be a **formula over pool state**, fit on
  train, frozen, then applied unchanged to holdout. Never "the historically best
  size was $17.38."

## II.6 The business ceiling, stated plainly

4.5 tradeable launches/day × ~1 signal each × $25–50 clip × 5% net
≈ **$6–11/day**. In the median token this is not a business.

The money is entirely in the top decile: first-hour volume $224k, capacity in
the hundreds to low thousands, ~0.45 such launches/day. **So the engine's real
job is to identify, in real time and before trading, which decile a launch is
in.** Capacity itself is that classifier. This is why Part II precedes Part VII:
capacity estimation *is* the primary alpha, and the directional signal is
secondary.

---

# Part III — Architecture

Small, batch, in-memory. One pass over the tape produces a durable trigger table;
every hypothesis afterwards is a query over that table.

```
   Envio Postgres  (already exists)
          │
          ▼
   [1] EXTRACT      one SQL pass → per-launch tapes         tools/research/extract.mjs
          │
          ▼
   [2] REPLAY       append-only state, event-ordered        replay.mjs        (new)
          │
          ▼
   [3] FEATURES     pure fns of state; no future reads      features.mjs      (rewrite)
          │
          ▼
   [4] TRIGGERS     hypothesis eval → TRIGGER TABLE ★       hypotheses.mjs
          │
          ▼
   [5] FILLS        v4 tick math × 9-rung size ladder ★     fills.mjs         (new)
          │
          ▼
   [6] OUTCOMES     forward join, exit rules, capacity      outcomes.mjs      (new)
          │
          ▼
   [7] STATS        token-block bootstrap, controls         stats.mjs         (new)
          │
          ▼
   reports/  +  trigger_table.parquet
```

★ = the two components that decide whether this project works. Build them first.

## III.1 Rules that must hold in code

1. **Point-in-time.** A feature at trigger `t` may read state built only from
   events with `(block, logIndex) ≤ t`. Enforce structurally: the replay state
   object is append-only and features receive *only* that object, never the tape.
2. **Causal fills.** Entry is a simulated swap strictly after `t`. You may never
   fill at the price that told you to trade.
3. **Full population.** Dead, illiquid, and never-traded launches stay in the
   cohort and in the control. Eligibility may filter on *point-in-time* facts
   only, never on outcomes.
4. **Trigger table is immutable.** Once written for a commit hash, results are
   read from it. Re-running with new thresholds writes a *new* table with a new
   id, and increments the pre-registered hypothesis count.

## III.2 Explicitly not building

Unified live/historical state engine (premature — no validated signal yet), ML,
feature store, hypothesis DSL, streaming infrastructure, sub-second research,
empirical gas distributions. All were in the original notes. All are cut.

---

# Part IV — Data layer

## IV.1 Available now (Envio schema — use it)

| entity | what it gives you | notes |
| --- | --- | --- |
| `Swap` | the tape: `origin`, `isBuy`, `amountUSD`, `amountToken`, `priceUSD`, **`sqrtPriceX96`, `liquidity`, `tick`, `fee`** | the four bold fields are what make a real fill simulator possible |
| `Launch` | lifecycle timestamps, `path`, `status`, `blocksToFirstSwap`, `isTradeable` | |
| `Pool` | `fee` (static — **do not use for costs**), `tickSpacing`, `hooks`, `initialLiquidity*` | `hooks` is an unexploited identity feature |
| `Auction` / `Bid` / `AuctionBidder` | pre-price demand; **`Bid.kind = EXITED`** with `refund` | reconstruct running totals from `Bid`, never read `Auction` aggregates (they are at-head values = look-ahead) |
| **`TokenTransfer`** | **`preTrade`, `supplyShare`, `fromCreator`, `counterpartyIsPool`** | the funding graph. Highest-value unexploited data in the repo |
| `Creator` | `launchCount` etc. | must be rebuilt chronologically before use |
| `TokenTrader` | per-token trader index | |

## IV.2 Missing — and what to do about each

| missing | needed for | action |
| --- | --- | --- |
| **tick-level liquidity map** (`ModifyLiquidity` is decoded but discarded) | exact impact beyond the active tick; LP-withdrawal / rug detection | **ADD.** New entity `LiquidityEvent { pool, sender, tickLower, tickUpper, liquidityDelta, block, logIndex }`. Cheap — the event is already being handled. This is the single highest-value schema change. |
| tx receipts / gas | empirical gas model | **DO NOT ADD.** Gas is 1–2 bps of a 736 bps cost. Use the constant `$0.02`. |
| mempool / sequencer timestamps | sub-second research | **DO NOT ADD.** Out of scope. |
| off-chain social/attention | the "attention" hypotheses in the old notes | **DO NOT ADD.** Not testable here; do not invent a proxy. |
| `NativeTransfer` (table exists, **0 rows**) | wallet-funding graph, fresh-wallet detection | populate via `tools/funding.mjs` **only if** H-12/H-15 show promise. |

## IV.3 Sync prerequisite

The indexer is ~30% synced and the indexed window contains **zero INSTANT-path
launches**. **Complete the sync before any go/no-go decision.** Running the
programme now is fine for building and debugging the machinery; it is not fine
for believing a verdict.

---

# Part V — The fill simulator (build this first)

## V.1 Requirement

Given `(pool_state, direction, size_usd)` return a realistic fill:

```
simulateFill(poolState, direction, sizeUsd) -> {
  filled: bool,
  fillReason: 'OK' | 'NO_LIQUIDITY' | 'EXCEEDS_POOL' | 'NO_PRINT_AFTER',
  avgPriceUsd,          // size-weighted execution price, not spot
  impactBps,            // (avgPrice / spot − 1) in bps
  feeUsd,               // sizeUsd × swapFee
  tokensOut,
  endSqrtPriceX96,      // where the pool is left
}
```

`poolState = { sqrtPriceX96, liquidity, tick, tickSpacing, feePips, token0IsQuote }`
— all four available on every `Swap` row.

## V.2 Method

Standard Uniswap v3/v4 concentrated-liquidity math within the active tick range:

```
Δquote_in       →  Δ√P = Δquote / L                      (quote → token)
Δtoken_out      =  L · (1/√P₀ − 1/√P₁)
```

Cross-tick behaviour is unknown without the liquidity map, so **until
`LiquidityEvent` is indexed:**

- simulate within the active range only;
- if the trade would exit the active range, return `fillReason:'EXCEEDS_POOL'`
  and treat the rung as **unfillable** — do not extrapolate.

Unfillable rungs are a *result*, not a gap. A signal that cannot be filled at
$100 is a signal with $50 capacity, and that is the finding.

## V.3 Validation gate — mandatory, blocking

**Replay observed swaps through the simulator. For each real swap, feed its own
`amountQuote` and the previous swap's `sqrtPriceX96`, and check the simulator
reproduces the observed `sqrtPriceX96`.**

Acceptance: **median relative error < 5 bps on ≥ 10,000 real swaps.**

If the simulator cannot reproduce trades that actually happened, it cannot price
yours, and every number downstream is fiction. Do not proceed past this gate.

## V.4 Cost assembly

```
entry_cost_usd = size · (fee_at_fill + impact_entry)
exit_cost_usd  = proceeds · (fee_at_exit + impact_exit)     # at EXIT pool state
gas_usd        = 0.02
net_pnl_usd    = proceeds − size − entry_cost − exit_cost − gas
net_return     = net_pnl_usd / size
```

`fee_at_fill` comes from the **fill swap's `Swap.fee`**, never `Pool.fee`.

---

# Part VI — Feature layer

## VI.1 Discipline

Before any hypothesis is tested, run the **collinearity audit**:

> Rank-correlate {unique buyers, new buyers, swaps, volume USD, buy/sell ratio,
> |return|} per 60s bin across all traded launches. Any pair with ρ > 0.85
> collapses into one hypothesis.

Expectation: buyers / swaps / volume / imbalance collapse into a single "activity
intensity" factor that is ~90% price momentum. If so, testing them separately is
not diversification — it is the same bet placed four times with an inflated
multiple-testing count.

**Every feature that survives must additionally be reported residualised on
same-window price return.** If the residual carries no information, the feature
*is* momentum and should be labelled as such.

## VI.2 Feature families (candidates, not beliefs)

**Execution / capacity — compute these first, they are the primary alpha**
`spot_price`, `active_liquidity`, `fee_at_t`, `impact_bps_at[ladder]`,
`size_max(500bps)`, `size_star`, `fee_tier_class`, `hooks_address`

**Participation** (10s/30s/60s bins)
`unique_buyers`, `new_buyers`, `repeat_buyers`, `buyer_seller_ratio`,
`buyer_arrival_rate`, `Δbuyer_arrival_rate`

**Flow**
`buy_usd`, `sell_usd`, `net_flow`, `net_flow / active_liquidity`,
`flow_implied_move − realised_move` ← the divergence primitive

**Activity**
`swaps_per_bin`, `volume_usd`, `trade_size_p50/p90`, `Δ` of each

**Price (controls, not signals)**
`return_10s/30s/60s`, `dist_from_running_high`, `realised_vol`

**Funding graph — the differentiated data**
`pretrade_supply_share_top1/top5/top10`, `creator_retained_share`,
`n_pretrade_recipients`, `pretrade_recipient_sold_flag`

**Auction (pre-price)**
running `net_bid_usd`, `unique_bidders`, `bidder_arrival_rate`,
**`exit_rate_last_quartile`**, `bidder_to_buyer_carryover`

**Creator** — rebuilt chronologically, forward-only
`prior_launch_count`, `prior_launch_traded_rate`, `prior_median_1h_return`

## VI.3 Point-in-time enforcement

- Rebuild `Auction`, `Creator`, and any wallet label **incrementally in
  `(block, logIndex)` order**. The existing `annotateSmartMoney` in
  `features.mjs` is the correct pattern — copy it.
- Never read an at-head aggregate (`Auction.netBidUSD`, `Creator.launchCount`,
  `Token.athPriceUSD`) into a feature. Those are future values.
- Bin resolution: **10s, 30s, 60s only.**

---

# Part VII — Hypothesis register

Pre-registered. Ten hypotheses. Adding an eleventh increments the multiple-testing
count and must be recorded with a timestamp and commit hash **before** it is run.

Ranked by expected value per unit of effort, which — given Part I.4 and Part II —
puts filters and exits *above* entries.

## Tier A — do these

### A1. Fee-tier / execution-cost filter
**Claim:** restricting to pools whose round-trip hurdle at $100 is below X bps
raises median net return more than any directional signal.
**Why:** the fee floor is 3.26% median and 1.54% on the 3000 tier. Halving the
hurdle is a larger effect than any predicted move observed so far.
**Data:** `Swap.fee`, `Pool.hooks`, pool state. All at pool-init time.
**Falsifier:** low-hurdle cohort shows no better median net return than the full
cohort across ≥ 15 tokens.

### A2. Exit-rule research (the reframe)
**Claim:** given a position, a mechanical exit beats buy-and-hold-to-horizon.
**Why:** median forward return 0.0%, p25 −48.3%. The mass is in the left tail.
Every launch contributes an observation, so this has the largest effective sample
in the project.
**Rules to test (pre-registered):** first N% drawdown from running high (N ∈
{20,35,50}); first bin with sells > buys; first negative `liquidityDelta`; fixed
time stop.
**Falsifier:** no exit rule beats hold-to-horizon on median net return.

### A3. Pre-trade allocation concentration
**Claim:** launches where a few addresses received a large share of supply
*before the first trade* underperform after the first 15 minutes.
**Why:** those addresses are the marginal seller. Pre-price, non-momentum,
point-in-time, and entirely unexploited — neither original note mentions it.
**Data:** `TokenTransfer` where `preTrade = true` — `supplyShare`, `fromCreator`.
**Usable as a filter even if the directional version fails**, which at a 7.4%
hurdle is worth more.
**Falsifier:** top and bottom concentration terciles show no separation in median
15m/1h return across ≥ 15 tokens.

### A4. Capacity as signal
**Claim:** `size_max(t)` computed at first-swap time predicts which launches are
worth trading at all (i.e. it classifies the top volume decile in advance).
**Why:** Part II.6 — the business exists only in the top decile, and capacity is
computable before you trade.
**Falsifier:** `size_max` at t+60s has no rank correlation with first-hour volume.

### A5. Auction demand → post-migration return  *(blocked on sync)*
**Claim:** conditional on migration, auction demand shape predicts the first hour.
**Why:** the only genuinely pre-price signal on this chain, with a **52-second**
median reaction window — the one latency budget a non-colocated system can hit.
**Warning:** only 17.6% of auctions migrate, so the signal is entangled with
migration itself. Must condition on migration having occurred.
**Blocker:** n ≈ 33 today. **Do not run to a verdict before full sync.**

### A6. Auction exit behaviour  *(blocked on sync)*
**Claim:** high `BidExited` rate in the final quarter of an auction predicts
post-migration weakness.
**Why:** capital withdrawing before a price exists. No swap-data analogue.

## Tier B — after Tier A resolves

### B1. Participant acceleration, residualised
The old H1/H2/H7 collapsed into **one** hypothesis, tested on the residual after
regressing out same-window price return. If the residual is empty, this family is
momentum and is closed permanently.

### B2. Flow/price divergence
Realised move smaller than the move implied by net flow against the pool curve —
someone is absorbing. **The sign of the edge is the experiment**, not an
assumption. Replaces the old "volume up, price flat", which in a single-sided CL
pool mechanically measures two-sided churn, i.e. distribution.

### B3. Bidder → buyer carryover
Do non-exiting bidders become buyers post-migration? Distinguishes real demand
from auction farming.

### B4. Creator track record, chronological

### B5. Liquidity withdrawal as an exit trigger — **blocked on `LiquidityEvent`**

## Tier C — controls, expect nothing

### C1. Smart money (`priorRealizedPnl`)
The existing chronological implementation is correct, but the label can only see
PnL from indexed launchpad pools — so auction-settled and airdropped wallets book
$0 and the label means "round-tripped in launchpad pools", not "makes money."
Keep as an informative null.

### C2. Repeat buyers — control on B1.

### C3. NULL control — **must run every invocation and must return inconclusive.**
If it ever reports +EV, the harness is broken and the entire run is void.

## Rejected — with reasons

| idea | why rejected |
| --- | --- |
| sub-second / ms alpha decay | no clock finer than 1s exists |
| empirical gas model (4 sections of note 1) | 1–2 bps of a 736 bps cost, not in schema |
| buy/sell imbalance as its own hypothesis | in a single-sided CL pool it is mechanically price return |
| "volume up, price flat" as stated | measures two-sided churn = distribution, not accumulation |
| fast-first-fill as a signal | fires on ~60% of launches, and is unactionable 1.8s after the fact |
| lifecycle narratives (expansion→distribution→collapse) | unfalsifiable without point-in-time state definitions |
| microstructure / absorption | blocked on tick liquidity **and** sub-second timing |
| "thousands of hypotheses" | with n ≈ 10 tokens this guarantees false discoveries and cannot be corrected for |
| unified live/historical engine, ML, feature store | premature; no validated signal exists |

---

# Part VIII — Validation protocol

## VIII.1 Splits

- **Train / holdout by launch creation time**, 70/30. Never random — launches
  minutes apart share a regime.
- **Fresh cohort:** after sync completes, launches indexed later form a third,
  never-touched set. This is where a go/no-go decision is actually made.

## VIII.2 Statistics — the corrections that matter

| wrong (currently in the harness) | right |
| --- | --- |
| bootstrap CI of the **mean** | **median** + winsorised mean; report both |
| resample **trades** | **resample tokens** (block bootstrap) — the only n that is real |
| `MIN_SAMPLES = 30` triggers | `MIN_SAMPLES = 30` triggers **AND `MIN_DISTINCT_TOKENS = 15`** |
| eligibility requires `bins.length ≥ 3` | **survivorship leak** — a launch that died in 2 minutes is the denominator. Eligibility = `firstSwapAt > 0` only |
| single verdict | verdict per size rung; decision read off the $100 benchmark column |

## VIII.3 Controls — all three, every run

1. **Timing control.** Same cohort, entered unconditionally at the signal's own
   median trigger age. (Already implemented; keep.)
2. **Momentum control.** Same cohort, entered on same-window price return alone.
   **New, and the one that kills most of the hypothesis list.** A signal must
   beat this, not just zero.
3. **NULL control.** Pseudo-random trigger; must return inconclusive.

## VIII.4 Multiple testing

Record in a pre-registration file, committed before each run:

```
run_id, commit_hash, timestamp,
hypotheses_registered[], thresholds[], horizons[], sizes[],
cumulative_hypothesis_count
```

Apply Benjamini–Hochberg FDR across the registered set at the benchmark size.
With ~10 effective tokens, **10 hypotheses is the correct budget.** If you find
yourself at 50, stop and re-read Part I.3.

## VIII.5 Verdict rule

A hypothesis is **TRADEABLE** only when *all* hold on **holdout**:

```
distinct_tokens        ≥ 15
median net return      > 0            at the benchmark size
winsorised mean        > 0            at the benchmark size
token-bootstrap CI     excludes 0     (median)
beats timing control   yes
beats momentum control yes
fill rate              ≥ 60%
NULL control           inconclusive
```

Anything less is **CANDIDATE**, **INSUFFICIENT EVIDENCE**, or **REJECTED**.
"Insufficient evidence" is the expected and honest answer most of the time.

---

# Part IX — Output artifacts

## IX.1 Trigger table (one row per trigger × size rung)

```
-- identity
run_id, commit_hash, hypothesis_id, threshold_set_id
launch_id, symbol, path, cohort            -- train | holdout | fresh
trigger_ts, trigger_block, trigger_log_index, bin_index, launch_age_s

-- state at t (point-in-time)
feature_vector_json
spot_price_usd, active_liquidity, fee_bps_at_t, tick
size_max_500bps, size_star

-- controls
price_return_same_window                    -- ALWAYS recorded, for residualising
timing_control_return, momentum_control_return

-- the size ladder (one row per rung)
size_usd
filled, fill_reason
entry_px_avg, entry_impact_bps, entry_fee_usd
exit_px_avg,  exit_impact_bps,  exit_fee_usd
exit_rule_id, exit_ts, exit_reason           -- horizon | drawdown | flow_flip | dead
gas_usd
gross_pnl_usd, net_pnl_usd, net_return

-- diagnosis only, never a decision input
fwd_return_30s, _1m, _5m, _15m, _1h, _6h, _24h
n_prints_after, exit_capacity_usd, token_died_within_horizon
```

Two columns are non-negotiable and appear in neither original note:
`price_return_same_window` (so any result can be residualised after the fact) and
`fill_reason` (so unfillable rules are visible rather than silently dropped).

## IX.2 Per-hypothesis report

```
H-A3  Pre-trade allocation concentration          run 2026-08-12  commit a1b2c3d

  triggers 412   distinct tokens 28   fill rate 74%   median trigger age 4m

  CAPACITY CURVE (holdout, median net return)
    $1     +4.9%   ████████        fill 96%
    $5     +5.8%   █████████       fill 95%
    $10    +5.9%   █████████       fill 94%
    $25    +5.1%   ████████        fill 91%
    $50    +3.4%   █████           fill 84%
  ▶ $100   +1.2%   ██              fill 71%   ← benchmark
    $250   −4.1%   ░               fill 43%
    $500   −13.8%  ░               fill 19%
                                   capacity ≈ $25–50

  BENCHMARK ($100, holdout)
    median  +1.2%   winsor mean  +0.9%   token-CI [−0.4%, +3.1%]
    timing control  −0.6%      momentum control  +0.8%
    exit_capacity < entry_capacity in 31% of trades

  VERDICT: CANDIDATE — CI includes zero at benchmark size.
           Tradeable at $10–25 pending fresh-cohort confirmation.
```

## IX.3 Run-level report

Cohort composition (incl. dead launches), NULL control result, cumulative
hypothesis count, FDR-adjusted survivors, and the cost-model parameters used.

---

# Part X — Sizing policy and the path to live

## X.1 Sizing policy — a formula, never a fitted constant

**Wrong:** "the historically best size was $17.38."
**Right:** a rule over observable pool state, fit on train, frozen, applied
unchanged to holdout:

```
size = clamp(
  min( size_max(500bps),                    # execution ceiling
       size_where(marginal_impact ≤ ⅓ · expected_gross_edge),
       max_fraction_of_bankroll ),
  MIN_CLIP,                                  # $5 — below this gas dominates
  MAX_CLIP )                                 # risk limit
```

`expected_gross_edge` comes from the **train** cohort at the benchmark size and
is frozen. The size that results varies by pool because pool state varies —
that is the point.

## X.2 Signal output shape

```
Signal          A3 · pre-trade concentration
Pool            fee tier 3000 (low-hurdle) · hurdle @$100 = 1.9%
Expected gross  +6.4%   (train, frozen)
Recommended     $180    (impact-limited)
Maximum         $340    (500 bps ceiling)
Exit rule       35% drawdown from running high, or +15m
Capacity        HIGH
```

Same signal, thin pool:

```
Recommended     $12     Maximum $31     Capacity LOW
```

Same rule. Different capital. That is the whole amendment, implemented.

## X.3 Path to live

```
holdout survives
    ↓
fresh cohort survives (post-sync launches, never touched)
    ↓
PAPER: run live, log every would-be trade, compare realised fills
       to simulated fills for ≥ 2 weeks
    ↓
gate: |realised − simulated| impact within 25%
    ↓
REAL, minimum clip, rules only, no discretion
    ↓
re-measure every cost parameter monthly
```

The paper stage exists for one reason: to test the **fill simulator** against
reality. That is the component most likely to be wrong and the one whose error
destroys the strategy silently.

---

# Part XI — Build plan

Each milestone has an acceptance test. Do not start the next until the current
one passes.

### M0 — Re-measure ground truth *(0.5 day)*
Re-run every measurement in Part I against the current DB; write results to
`docs/research/GROUND_TRUTH.md` with the sync block. Repeat after full sync.
**Accept:** the document exists and states its sync block.

### M1 — Fix the existing harness *(1–2 days)*
- Remove the `bins.length ≥ 3` survivorship gate (`hypotheses.mjs:24`).
- Take fees from the fill swap's `Swap.fee`, not `Pool.fee` (`engine.mjs:70`).
- Token-level block bootstrap replacing trade-level (`engine.mjs`).
- Add `MIN_DISTINCT_TOKENS = 15`.
- Median-based verdict; winsorised mean alongside.
**Accept:** self-test still passes; NULL control still inconclusive; the
previously-excluded short-lived launches now appear in the cohort count.

### M2 — Fill simulator *(1–2 days)* ★
Implement Part V. **Accept: median error < 5 bps reproducing ≥ 10,000 real
swaps.** Blocking gate — nothing downstream is valid without it.

### M3 — Size ladder + capacity curve *(1 day)* ★
Nine rungs, entry and exit simulated separately, exit priced at exit-time pool
state. **Accept:** capacity curves render for the NULL control and show no size
at which it is profitable.

### M4 — Cost model calibration *(0.5 day)*
Fit `impact_coef` per pool from observed swaps; produce the hurdle curve per pool
class. **Accept:** the Part II.2 table reproduces from code, per fee tier.

### M5 — Collinearity audit *(2 hours)*
**Accept:** a correlation matrix, and a written decision on which of B1's
components collapse.

### M6 — Tier A hypotheses *(3–4 days)*
A1, A2, A3, A4 against train + holdout with all three controls.
**Accept:** a report per Part IX.2 for each, with an explicit verdict.

### M7 — Finish sync, then A5/A6 *(indexer time)*
**Accept:** ≥ 200 traded launches and ≥ 100 migrated auctions before running.

### M8 — `LiquidityEvent` entity *(0.5 day, only if M6 found something)*
Unblocks B2/B5 and cross-tick fills.

### M9 — Paper trading *(2 weeks)*
Per Part X.3.

**Total to a real go/no-go: ~2 weeks of work plus sync time.**

---

# Part XII — Kill criteria

Decide these now, while you have no position and no sunk cost.

**Kill the project if, after M6 on a fully synced dataset:**

- no hypothesis achieves positive median net return at ≥ $25 on holdout across
  ≥ 15 distinct tokens; **or**
- every apparent edge disappears once residualised on same-window price return
  (i.e. everything is momentum, and momentum does not clear a 3.3% floor); **or**
- the fill simulator cannot reproduce observed swaps within 5 bps — meaning the
  pool mechanics here are not modellable from indexed data.

**Kill an individual hypothesis when:** it fails the momentum control, or its
capacity curve is negative at every rung ≥ $10, or it requires data that does not
exist (do not substitute a proxy — that is how the original notes produced
untestable hypotheses).

**Downgrade, don't kill, when:** an edge is real but capacity-limited to < $25.
Log it; it may become tradeable if the launchpad's public front end raises
liquidity by an order of magnitude.

---

# Appendix A — Frozen constants

```
GAS_ROUND_TRIP_USD      = 0.02
BENCHMARK_SIZE_USD      = 100
SIZE_LADDER             = [1, 5, 10, 25, 50, 100, 250, 500, 1000]
MIN_CLIP_USD            = 5
COST_CEILING_BPS        = 500
BIN_SECONDS             = [10, 30, 60]
HORIZONS_S              = [30, 60, 300, 900, 3600, 21600, 86400]
MIN_SAMPLES             = 30
MIN_DISTINCT_TOKENS     = 15
TRAIN_FRACTION          = 0.70
HYPOTHESIS_BUDGET       = 10
```

Measured, re-measure after sync:

```
FEE_BPS_PER_SIDE_MEDIAN = 163      # from Swap.fee, NOT Pool.fee
IMPACT_BPS_PER_USD      = 2.04     # median traded pool
IMPACT_BPS_AT_100USD    = 204      # p25 82, p75 451
HURDLE_FLOOR_BPS        = 326      # scale-invariant; the real enemy
OPTIMAL_CLIP_USD        = 7        # median pool; ~32 in top-decile pool
```

# Appendix B — The five mistakes this document exists to prevent

1. **Believing trigger count is sample size.** It is ~10 tokens. Bootstrap by
   token.
2. **Costing trades with a flat bps haircut.** Fees are dynamic and 1.6× the
   static value; impact is 204 bps at $100 and 451 bps in the p75 pool.
3. **Testing one fixed size.** A signal is `EV(size | pool state)`, not a number
   — but the ladder reports capacity, it does not select winners.
4. **Mistaking momentum for a signal.** Buyers, volume, swaps and imbalance are
   one collinear factor. Residualise on price return or you will rediscover
   momentum five times and call it five hypotheses.
5. **Optimising infrastructure before establishing edge.** 230k rows fit in
   memory. The original notes budgeted more design effort to gas modelling
   (1 bp) than to price impact (204 bps).
