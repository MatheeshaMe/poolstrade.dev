# Adversarial review — meme-coin alpha engine

Reviewing `docs/research/1.md` and `docs/research/2.md` against the chain data
that actually exists in this repo. Every number below was measured from the
Envio Postgres on 2026-08-07, not assumed.

**Verdict up front:** the notes describe a research program whose binding
constraint they never measure. That constraint is execution cost against
effective sample size, and once measured it invalidates roughly two-thirds of
the proposed work — including the entire latency/alpha-decay chapter, the entire
gas-modelling chapter, and most of the hypothesis library, which turns out to be
one hypothesis wearing six hats.

There is a real research programme left over. It is much smaller, it points at
data neither note mentions, and it probably isn't a directional-entry strategy.

---

## Step 0 — Ground truth (do this before reading anything else)

The notes were written without checking the tape. Here is the tape.

| what the notes assume | what the data says |
| --- | --- |
| research at 1s / 250ms / 100ms resolution | block timestamps have **1-second** granularity, and **1.93 blocks share each timestamp** (max 10). Sub-second is orderable by `(block, logIndex)` but not *timeable*. |
| "alpha decay curve at 0/100/250/500ms" | unmeasurable. No mempool feed, no sequencer timestamps, no tx receipts indexed. There is no clock in this dataset finer than a second. |
| gas is a first-class cost worth 4 sections and P25–P99 modelling | gas is **not indexed at all** (no receipt data in the schema), and is ~$0.01 — **0.01%** of a $100 trade. |
| slippage 150 bps per side | a **$75–150 swap moves price a median of 204 bps** (p25 82, p75 451). Measured directly from consecutive prints. |
| pool fee = `Pool.fee` | `Pool.fee` is the *static* initialize fee. Actual `Swap.fee` on the traded cohort runs **1.6–2.6× higher** (static 10000 → paid 16306; static 3000 → paid 7716). Dynamic-fee hooks. |
| "n = 2,000 triggers is a good sample" | 290 launches indexed, **51 have ever traded**. Top 2 launches = **68%** of all 230k swaps; top 9 = **~96%**. |
| auction demand is a rich pre-price signal | **140** auctions have any bid; **35** exceed $250 net demand; **33** of those traded. Largest auction ever: **$6,137** total committed. |
| "mean return +3.5% on n=2000 is interesting" | unconditional 5m→1h return across 51 traded launches: **median 0.0%**, p25 **−48.3%**, p75 +7.9%, **mean +854%**. |

Three more facts that change the plan:

- **`blocksToFirstSwap` p50 = 18 blocks ≈ 1.8 seconds.** The "be the first buyer"
  game is decided inside two seconds. You cannot play it through Envio→Hasura,
  and you cannot *research* its decay curve at 1-second timestamp resolution.
- **Last bid → first pool swap: p25 31s, p50 52s, p75 179s.** This is the only
  window on the chain with a latency budget a non-colocated system can hit.
- **The indexer is 30% synced** (block 9.0M of 30.1M head), and every launch in
  range is `AUCTION` path — **zero `INSTANT` launches**, though `FINDINGS.md`
  says 828 of them exist at head. Anything you conclude today is drawn from the
  auction-only era of this chain and does not generalise.

### The arithmetic that governs everything

Round-trip cost of a $100 position, median traded pool:

```
entry impact      204 bps
exit impact       204 bps
fee in            163 bps   (actual Swap.fee, not Pool.fee)
fee out           163 bps
gas                 1 bps
                 ────────
                  735 bps  ≈ 7.4%
```

The unconditional median forward return over the same period is **0.0%**.

So: **you need a signal whose conditional median move exceeds ~7% at your exit
horizon, in a population whose median move is zero, measured on ~10 effectively
independent tokens.** That is the actual research question. Neither note poses
it.

This also kills the notes' own framing of a good result. Note 1 §22 offers
`n=2,000, mean +3.5%, median +1.8%` as the aspirational finding. On this chain
that is a **−4% strategy** and the n is fake.

---

## Step 1 — What was actually claimed

Deduplicated across both notes. Both documents say the same things; note 2 is
note 1 with the arithmetic removed.

### Hypotheses (falsifiable claims about the market)

| # | claim | appears as |
| --- | --- | --- |
| A | Participant *acceleration* (2nd derivative of distinct buyers) precedes price expansion | 1-H1, 2-§5, "H1 unique buyers doubling" |
| B | Sustained buy/sell imbalance leads price rather than lagging it | 1-H2, 2-§5 |
| C | Pre-pool auction demand acceleration predicts post-pool expansion | 1-H3, 1-H8, 2-§5 |
| D | Participation by already-profitable wallets predicts continuation | 1-H6, 2-§3 |
| E | Repeat buyers (conviction) predict continuation | 1-H7 |
| F | Speed of first fill predicts outcome | 1-H6 (existing) |
| G | Volume rising while price is flat ("hidden accumulation") predicts expansion | 1-H4, 2-§5 |
| H | Demand rising while *liquidity falls* predicts expansion | 1-H5 |
| I | Lifecycle state transitions (expansion→distribution→collapse) are detectable and tradeable | 1-H9, 2-§5 |
| J | Microstructure events (absorption, liquidity consumption, exhaustion) are tradeable | 1-H10 |

### Features (measurement primitives, not claims)

Everything in note 1 §6 and note 2 §3. These are fine as a menu. They are not
hypotheses and listing them is not research.

### Implementation details

Event-sourced replay; incremental rolling state; shared historical/live state
engine; per-hypothesis observation windows; trigger records; forward-outcome
join; train/holdout by launch time; bootstrap CIs; null control.

Most of this is already built in `tools/research/`. The notes propose it as if
it doesn't exist.

### Assumptions (unstated, load-bearing, and mostly wrong)

1. That second-level and sub-second research is possible from this data.
2. That gas matters.
3. That trigger count is sample size.
4. That the mean is the right statistic.
5. That the hypothesis families are independent of each other.
6. That "volume up, price flat" is mechanically possible in these pools.
7. That the fill price is the observed market price.
8. That more hypotheses is better ("thousands of hypotheses", "hundreds or
   thousands of measurable relationships").

### Unsupported claims

- *"The edge is knowing exactly when the market state changed."* Asserted, never
  argued. On a chain where the first fill lands 1.8s after tradeability and the
  top 2 tokens are 68% of the tape, the edge may equally be **not trading**, or
  trading the auction, or knowing when to exit.
- *"Latency is information."* True in general, unmeasurable here.
- *"Once you have real alpha, latency becomes part of the alpha."* Fine, but note
  1 §24 then budgets an entire research chapter to a curve that cannot be
  computed. That inversion is the tell: the notes optimise infrastructure before
  establishing signal, which note 1 §29 explicitly forbids.

---

## Step 2 — Attacking the hypotheses

### The collinearity objection (applies to A, B, C-activity, G, I)

In the first minutes of a launch, buyers/min, swaps/min, volume/min, buy-USD/min
and |return| are near-collinear. They are five measurements of one latent
variable: **trade arrival intensity**. Volume cannot accelerate without swaps
accelerating; swaps cannot accelerate much without new wallets, because wallet
counts and swap counts are nearly 1:1 early on (25,639 `TokenTrader` rows against
230,051 swaps *chain-wide*, but on the first-60s tape 854 of 1,286 wallets appear
exactly once).

**Consequence:** testing A, B, G and the "activity" half of C as separate
hypotheses is not diversification. It is the same bet placed four times, and it
inflates the multiple-testing count without buying any independence. Whichever of
them "wins" will be the one whose arbitrary threshold happened to land best.

**Do this first, before any backtest:** compute the rank correlation matrix of
{unique buyers, new buyers, swaps, volume USD, buy/sell ratio, |return|} per
1-minute bin across all traded launches. Any pair above ρ≈0.85 collapses to one
hypothesis. My expectation is that A/B/G collapse into a single "activity
intensity" factor and that factor is ~90% price momentum by another name.

That is the aggressive answer the brief asked for: **A, B and G are momentum
described in participant vocabulary.** The burden is on them to show incremental
information over `Δlog(price)` over the same window. Until they do, they should
be tested *residualised on price return*, not raw.

---

### A — Participant acceleration

- **Claim:** second derivative of distinct buyers predicts continuation.
- **Why it might work:** breadth is harder to fake than volume; one wallet can
  print $50k of volume, one wallet cannot be twenty wallets. Genuinely different
  information *if* it decouples from price.
- **Why it might not:** (i) collinear with price, above; (ii) new-buyer counts
  are trivially Sybil-able and this chain has cheap gas, so "twenty wallets" is
  ~$0.20 of gas to manufacture; (iii) at 1-second timestamp resolution with
  1.93 blocks per timestamp, "buyers in a 10-second window" has 10 observations
  of quantisation noise in it.
- **Available at decision time:** yes.
- **Leakage:** low. `buildBins` is clean here.
- **Confounder:** price. Also bot cohorts — I measured 73 wallets appearing in
  ≥4 different launches' first 60 seconds, accounting for ~20% of the early
  tape. Their arrival is a function of *their* scanner, not of the token.
- **Best measurement:** new-buyer arrivals residualised on same-window return and
  on same-window volume. If the residual carries nothing, the hypothesis is dead.
- **Resolution:** 10s–60s bins. Not 1s — there aren't enough events.
- **Expected horizon:** minutes.
- **Falsifier:** residualised version shows no lift over the price-only control
  on ≥15 distinct tokens.
- **Verdict:** **Tier B, and only as one hypothesis, not four.**

---

### B — Sustained buy/sell imbalance

- Same collinearity problem, worse. In a single-sided concentrated-liquidity
  launch pool, buy/sell imbalance and price return are close to mechanically
  identical — the price *is* the running integral of net flow against the curve.
- `H2` as written (`buys ≥ 4 AND buys ≥ 2×sells` for 3 consecutive minutes) is
  a slow, coarse restatement of "price went up for three minutes."
- **Verdict:** **Reject as an independent hypothesis.** Keep net-flow-vs-price
  *divergence* only (see G / new H-11).

---

### C — Auction demand → post-pool expansion

This is the most interesting idea in the notes and also the one most clearly
mis-sized.

- **Why it might work:** genuinely pre-price. Committed capital is observable
  before a pool exists. Median 52-second window between last bid and first swap
  is an executable reaction time. `Bid.kind = EXITED` gives you *withdrawal* of
  conviction, which has no analogue in swap data.
- **Why it might not, quantitatively:** the universe is too small and the money
  is too small.
  - 140 auctions with any bid; **35** with >$250 net demand; **33** of those
    traded. `H3` also requires a 2× jump plus ≥3 new bidders — realistically
    **5–15 triggers**, against `MIN_SAMPLES = 30`.
  - Largest auction in the dataset committed **$6,137**. Median auction
    committed **$0**. An auction that clears $500 tells you almost nothing about
    a pool that will do $1.3M of volume.
  - **Selection bias, severe:** only **17.6%** of auctions (50 of 284) ever go
    LIVE. So "high auction demand" is entangled with "auction actually migrated",
    and migration is itself a strong forward predictor. You must condition on
    migration having happened, which means the tradeable version of this signal
    fires *after* migration, not during the auction — collapsing the 52-second
    head start.
- **Leakage risk:** high and subtle. Any feature computed over the *completed*
  auction (final `netBidUSD`, `uniqueBidders`, `activeBidders`) is a look-ahead
  if the trigger is meant to fire mid-auction. `Auction` entity fields are
  running totals at head — you must reconstruct them from the `Bid` log, which
  `extract.mjs` does correctly. Keep it that way.
- **Best measurement:** two *separate* hypotheses, currently conflated:
  - **C1 (pre-migration):** does auction demand shape predict *whether* the
    auction migrates at all? Non-directional, larger sample (140), and you can
    trade it only if migration itself is tradeable — which it isn't directly.
    So this is a **filter**, not a signal.
  - **C2 (post-migration):** conditional on migration, does auction demand shape
    predict the first hour of pool returns? n ≈ 33 today. Underpowered but
    honest. **Wait for the resync.**
- **Falsifier:** on the full-sync cohort, C2 shows no separation between top and
  bottom demand tercile at 15m/1h, measured on median.
- **Verdict:** **Tier A on the reframed C2 + the exit-behaviour variant below —
  but blocked on data. Do not run it at n=33 and believe the answer.**

---

### D — Smart money

- The harness's `priorRealizedPnl` fix is correct and well done. The look-ahead
  version of this is the single most common way to fake a crypto backtest and
  `features.mjs` genuinely avoids it.
- **But it still can't work here, for a structural reason neither note notices:**
  a wallet's realized PnL is only observable from swaps *in indexed launchpad
  pools*. `features.mjs` correctly clamps sold units to bought units, which means
  wallets funded by airdrop, auction settlement or transfer book **$0** profit.
  On a chain where the auction path dominates, that is most of the interesting
  wallets. So the "smart" label is measuring "wallet that round-tripped inside
  launchpad pools", not "wallet that makes money."
- Also: `$1,000` realized profit on a chain whose median swap is **$34** selects
  a very small set, and one that is mostly market-makers and arbitrage bots whose
  presence signals *pool profitability*, not *token direction*.
- **Verdict:** **Tier C.** Keep it running as the informative null it already is.
  If it stays inconclusive, that is a publishable-quality finding for your own
  purposes: smart money confirms, it does not cause.

---

### E — Repeat buyers / conviction

- Cheap, price-independent, fine as a control. Same Sybil objection as A but
  weaker (re-entry costs more to fake than fresh wallets).
- **Confounder not considered:** repeat buyers are mechanically produced by
  **failed/partial fills and DCA bots**, both of which are noise.
- **Verdict:** **Tier C.** Keep as a control on A.

---

### F — Fast first fill

- `H6` fires when `blocksToFirstSwap ≤ 50`. Measured: p25 = 9, p50 = 18. So the
  rule fires on roughly 60% of launches. A rule that fires on the majority of the
  population is a cohort definition, not a signal.
- More importantly it is **not actionable**: by the time you observe "the pool
  filled fast", the fast fill has happened and you are buying from whoever got
  there in 1.8 seconds.
- **Verdict:** **Reject as a signal. Keep as a cohort covariate.**

---

### G — Volume up, price flat ("hidden accumulation")

- **Mechanically suspect.** In a concentrated-liquidity launch pool, volume
  without price movement requires buys and sells to offset. So G does not detect
  accumulation — it detects **two-sided churn**, which is the opposite of the
  stated story. Someone is distributing into the buying.
- `H7`'s `drift < 0.1` over 4 minutes is also loose: 10% is not "flat" for a
  token whose p25 hourly move is −48%.
- **There is a real hypothesis hiding here**, but it is the divergence version,
  not the level version — see H-11 below.
- **Verdict:** **Reject as stated. Redesign (H-11).**

---

### H — Demand up, liquidity down

- Untestable as stated with current data. `ModifyLiquidity` is *ingested* but no
  tick-range entity is persisted; only `Pool.liquidity` (the active-tick
  liquidity at last touch) exists. You cannot distinguish "LP withdrew" from
  "price moved into a thinner tick range."
- **Missing data, named:** a `PoolTickLiquidity` / `LiquidityEvent` entity
  carrying `tickLower`, `tickUpper`, `liquidityDelta`, `sender`. The events are
  already being decoded; they are being thrown away.
- **Verdict:** **Blocked on data.** Worth unblocking — it is the only route to a
  real price-impact model *and* to rug detection.

---

### I — Lifecycle transitions

- "Expansion → distribution → collapse" is a narrative, not a hypothesis. It is
  unfalsifiable as written because the states are defined by their outcomes.
- The one falsifiable version: **is the *transition* detectable before the
  outcome?** That requires defining each state by point-in-time observables only,
  and then showing the state label is stable — which nobody has done here.
- **Verdict:** **Reject until someone writes down a point-in-time state
  definition that doesn't reference the future.**

---

### J — Microstructure

- Right instinct, wrong chain. "Large buy absorption", "rapid liquidity
  consumption", "trade-size clustering" all need either tick-level liquidity
  (not persisted, see H) or sub-second timing (does not exist, see Step 0).
- **Verdict:** **Reject for now.** Revisit only after the liquidity entity lands.

---

### The two chapters that should be deleted outright

**Note 1 §11–14 (empirical gas model, P25–P99, cost modes).** Gas is 1 bp of a
735 bp round trip and isn't in the schema. Four sections of the design document
are devoted to a rounding error. Replace with one line: `gas = $0.02 round trip,
flat`.

**Note 1 §24 (latency / alpha decay at 0–500ms).** Not computable. Block
timestamps are 1-second and 1.93 blocks share each. The honest version of this
chapter is a **two-row** table: "can you act within the same block (no) / within
~2 seconds (maybe) / within ~30 seconds (yes)". Then design only for the third.

---

## Step 2b — Bugs in the existing harness

These matter more than any new hypothesis, because they determine whether the
current numbers mean anything.

1. **Survivorship leak in the eligibility gate.**
   `hypotheses.mjs:24` — `hasTape` requires `bins.length >= 3`. A launch that
   traded for two minutes and died is excluded from *both* the signal set and the
   base rate. That is precisely the population `RESEARCH.md §3` promises to keep.
   Fix: eligibility should be `firstSwapAt > 0`, with short-lived launches
   flowing through as unfilled or as losses.

2. **Fees are understated by 60–160%.**
   `engine.mjs:70` uses `tl.poolFee` (static `Pool.fee`). Measured actual
   `Swap.fee` on traded launches: static 10000 → paid 16306; static 3000 → paid
   7716. These are dynamic-fee hooks. Fix: take the fee from the fill swap.

3. **Slippage is understated ~2×.** 150 bps assumed; 204 bps median measured for
   $75–150 trades. And it is a constant, when it should be a function of pool
   state and size — the p75 pool is 451 bps.

4. **Entry price is the post-swap price of someone else's trade.**
   `simulateTrade` fills at `entry.price * (1 + costRate)`, where `entry.price`
   is `Swap.priceUSD` — the price *after* that swap executed. Your own impact is
   then approximated by a flat bps. With `sqrtPriceX96` and `liquidity` on every
   swap row, you can do the real v4 tick math instead, at least within the active
   tick range.

5. **`MIN_SAMPLES = 30` counts triggers, not tokens.** With the top 2 launches
   holding 68% of swaps, thirty triggers can be three tokens. **Add a
   `MIN_DISTINCT_TOKENS` floor (I'd start at 15) and make it binding.**

6. **The verdict rule is built on the wrong statistic.**
   `verdict()` requires `signal.ciLow > 0` on a bootstrapped **mean**. The
   measured return distribution is median 0.0% / mean +854%. Bootstrap CIs for
   the mean of a distribution this heavy-tailed are badly under-covered — the
   procedure is not calibrated in either direction. Fix: judge on **median and
   on a trimmed/winsorised mean**, and bootstrap by **resampling tokens, not
   trades** (block bootstrap), which is the only way the CI reflects the true
   n≈10.

7. **`illiquid → return = −1`** writes off any position with <3 subsequent
   prints as a total loss. Defensible as a stress convention, but it is doing an
   enormous amount of work on a cohort where most launches barely trade, and it
   is applied to the signal set and base rate alike, so it mostly cancels. Make
   it visible as its own reported number rather than folded into a verdict.

Until 1, 2, 3, 5 and 6 are fixed, **every verdict this harness has produced
should be treated as void** — not wrong, unknown.

---

## Step 3 — Hypotheses worth adding

These are chosen because they use data the notes never mention, are not
restatements of momentum, and are computable point-in-time from the current
schema.

### H-11 — Net-flow / price divergence, residualised (replaces G)

Not "volume up, price flat" but: **realised price move is smaller than the move
implied by net flow against the pool curve.** Someone is absorbing. Direction of
the resulting edge is an open question — absorption by a buyer is bullish, by a
seller bearish, and the sign is exactly what the experiment should determine.
Computable now from `amountQuote`/`amountToken`/`sqrtPriceX96`. **Tier A.**

### H-12 — Pre-trade allocation concentration (the best untested idea in the repo)

`TokenTransfer` already carries `preTrade`, `supplyShare` and `fromCreator`.
Before a token has ever traded you can compute: how much of supply went to how
few addresses, from the creator, before any price existed. This is
**point-in-time, pre-price, non-momentum, and not in either note**. Claim:
launches with high pre-trade insider concentration underperform after the first
15 minutes, because those addresses are the marginal seller.

Tradeable as a **filter** (skip these launches) even if it is not a directional
entry — and given a 7.4% round-trip cost, filters are worth more than signals.
**Tier A.**

### H-13 — Auction exit behaviour as a leading negative signal

`Bid.kind = EXITED` with `refund` is capital *withdrawing* before a pool exists.
Claim: the exit rate in the final quarter of an auction predicts post-migration
weakness. Fires ~52 seconds before the first print. No swap-data analogue exists.
Sample is small but it is a genuinely different variable. **Tier A (blocked on
sync, alongside C2).**

### H-14 — Bidder→buyer carryover

Do wallets that bid and did *not* exit show up as buyers post-migration? A high
carryover rate means real demand converted; a low one means the auction was
farming. Identity-linked, point-in-time, computable from `AuctionBidder` +
`Swap.origin`. **Tier B.**

### H-15 — Creator track record, chronologically

`Creator.launchCount` and prior launches' outcomes, computed forward only. Serial
launchers on a launchpad are usually the most informative single covariate, and
this is trivially leak-free if you rebuild it in time order the way
`annotateSmartMoney` already does for PnL. **Tier B.**

### H-16 — The exit hypothesis (the reframe I'd actually push)

Given median forward return 0.0%, p25 −48.3%, and a 7.4% round-trip cost, the
expected value of the *average* entry is deeply negative. The distribution's
mass is in the left tail. So the highest-value research question on this chain is
probably not "when do I enter" but **"given that I am in, when do I get out, and
which launches do I never touch"**.

Concretely: hold every launch from first swap, and test exit rules (first N% draw
down from running high; first minute with sells > buys; first liquidity
withdrawal) against buy-and-hold. This has a **much larger effective sample**,
because every launch contributes, and it directly attacks the −48% p25.
**Tier A.**

### H-17 — Fee-tier regime as an executability gate

Pools exist on this chain with static fees of 32%, 87%, and 99%. Those pools are
untradeable by construction, and the fee is set by the creator/hook — i.e. it is
a *revealed-intent* variable available at pool-init time, before any trade.
Cheap to compute, immediately useful as a hard filter. **Tier B.**

---

## Step 4 — Engine design

The notes propose a general-purpose event-sourced feature platform. **You do not
need one.** The entire indexed universe is 230,051 swaps and 2,693 bids. That
fits in memory in a laptop process — which is exactly what `tools/research/`
already does. Building streaming infrastructure for 230k rows is the
infrastructure-before-alpha mistake note 1 §29 warns against, committed by note 1.

Keep the current shape. Change five things:

```
extract  (SQL, one pass)               ← exists, keep
   ↓
replay   (per-launch, append-only state)
   ↓
features (pure fn of state, no future reads)
   ↓
triggers → TRIGGER TABLE               ← make this the durable artifact
   ↓
fills    (v4 tick math, size-aware)    ← replace the bps haircut
   ↓
outcomes (forward join, by token)
   ↓
stats    (token-block bootstrap)       ← replace trade-level bootstrap
```

1. **The trigger table is the product.** Write it to Parquet/CSV once per replay.
   Every hypothesis then becomes a *query* over that table rather than a new
   backtest run. That is what makes "many hypotheses" cheap, and it is a far
   smaller change than the architecture the notes describe.

2. **Fills must use tick math.** `Swap` carries `sqrtPriceX96` and `liquidity`.
   Simulate the swap against the active-tick curve for your size, and *validate
   the simulator* by replaying observed swaps and checking it reproduces the
   observed `sqrtPriceX96` move. If it doesn't reproduce observed swaps, it
   cannot price yours. This validation is non-optional and is a day of work.

3. **Bootstrap by token.** Resample the 51 (later ~500) tokens with replacement,
   not the trades. This is the single change that makes the statistics honest.

4. **Pre-register.** Before running anything, write the hypothesis list, the
   thresholds, and the horizons to a file with a commit hash. Count them. The
   multiple-testing correction is only meaningful if the denominator is recorded
   before the numerator is known.

5. **Resolution: 10s / 30s / 60s bins only.** 1s and 5s bins are mostly empty
   (3.3 swaps per active second chain-wide, across all tokens) and the timestamps
   don't support them. Drop the 1s/5s tier from the design entirely.

**Do not build:** a live/historical unified state engine (correct in principle,
premature — you have no validated signal to run live), an ML layer, a feature
store, or a hypothesis DSL.

---

## Step 5 — What to record per trigger

```
token, launch_id, symbol, path, cohort(train|holdout)
trigger_ts, trigger_block, trigger_log_index, bin_index
hypothesis_id, hypothesis_commit, threshold_set_id
feature_vector (all features at t, including the control features)
price_return_same_window     ← the momentum control, recorded ALWAYS
pool_state: sqrtPriceX96, liquidity, tick, fee_observed
fill: sim_entry_px, sim_entry_impact_bps, size_usd, filled(bool), fill_reason
exit_rule_id, sim_exit_px, sim_exit_impact_bps, exit_ts
net_return, net_usd
fwd_return[30s,1m,5m,15m,1h,6h,24h]   ← mid-price, for diagnosis only
n_prints_after, token_died_within_horizon
```

Two columns there are non-negotiable and neither note mentions them:
`price_return_same_window` (so every result can be residualised on momentum
after the fact) and `fill_reason` (so unfillable rules are visible).

**Aggregate report, per hypothesis:** distinct tokens ≥ 15, median net return,
winsorised mean, token-bootstrap CI, lift over both the timing control *and* the
momentum control, fill rate, and the pre-registered hypothesis count at the time
of the run.

---

## Step 6 — Priority

### Tier A — do these, in this order

1. **Fix the harness** (survivorship gate, observed fees, token-level bootstrap,
   distinct-token floor, median-based verdict). Nothing else is interpretable
   until this lands. ~1–2 days.
2. **Build and validate the tick-math fill simulator.** The 7.4% round-trip cost
   is the thing that decides whether any of this is a business. ~1 day.
3. **Collinearity audit** of the feature set. Likely collapses hypotheses A/B/G
   into one and saves you weeks. ~2 hours.
4. **H-16, the exit hypothesis.** Largest effective sample, attacks the actual
   loss distribution, needs no new data.
5. **H-12, pre-trade allocation concentration.** Uses the funding graph neither
   note knows about. Pre-price, leak-free, and useful as a filter even if the
   directional version fails.
6. **Finish the sync**, then C2 + H-13 (auction demand and exit behaviour). These
   are the only genuinely pre-price signals on the chain and the only ones with a
   workable 52-second latency budget — but they are untestable at n=33.

### Tier B

H-11 (flow/price divergence), A as a single residualised hypothesis, H-14
(bidder→buyer carryover), H-15 (creator history), H-17 (fee-tier gate). Persist
the `ModifyLiquidity` tick data so H becomes testable.

### Tier C

D (smart money) and E (repeat buyers) — keep running as controls and informative
nulls, expect nothing.

### Reject

- **Sub-second / millisecond alpha decay research** — no clock exists for it.
- **The empirical gas model** (note 1 §11–14) — 1 bp of a 735 bp cost, and not in
  the schema.
- **B as an independent hypothesis** — it is price momentum.
- **G as stated** — mechanically measures churn, not accumulation.
- **F as a signal** — fires on 60% of the population and is unactionable.
- **I (lifecycle narratives)** — unfalsifiable without point-in-time state
  definitions.
- **J (microstructure)** — blocked on tick data and sub-second timing.
- **"Thousands of hypotheses"** — with ~10 effectively independent tokens, a
  thousand hypotheses guarantees false discoveries and cannot be corrected for.
  Ten pre-registered hypotheses is the right number for this dataset.
- **Unified live/historical state engine, ML, feature store** — premature.

---

## The one thing I'd want you to take away

Your notes are a well-written design for a research programme whose most
important number — what it costs to get in and out — was never measured. It is
**7.4% round trip at $100** in the median traded pool on this chain, against an
unconditional median forward return of **0.0%**, on **~10 effectively independent
tokens**.

That doesn't mean there's no edge. It means the edge, if it exists, has to be
large and coarse — a filter that keeps you out of the −48% p25, or an exit rule,
or the 52-second auction-migration window — and it is very unlikely to be a
subtle second-derivative-of-buyers signal harvested at 250-millisecond
resolution.

Build the cost model first. It will either kill this or tell you exactly how big
a move you need to find.
