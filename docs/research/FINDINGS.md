# Findings — first run of the corrected engine

**Companion to:** `SPEC.md` (the plan), `GROUND_TRUTH.md` (the measurements),
`REVIEW.md` (why most of the original plan was cut).

**Status:** the engine now implements SPEC Parts II, V, VI, VIII and IX. It was
run against the Envio Postgres at ~87% sync. This document records what it
found, including four places where **the SPEC itself is wrong** and one place
where the previous harness was producing an artifact rather than a result.

Reproduce with:

```bash
node tools/research.mjs selftest && node tools/research.mjs validate && node tools/research.mjs run
```

---

## 0. Headline

**No rule tested produces a positive median net return, at any size, at any
horizon, on any subset of the feature space.** The SPEC XII kill criterion for
long-side entry rules is met.

That is not the same as "the harness found nothing". It found four specific,
reproducible facts about this market, and the search that produced the null is
now trustworthy in a way the previous one was not.

---

## 1. What was wrong with the previous run

The earlier output ("nothing survived holdout") was correct by accident. Five
defects were each large enough to have produced that conclusion on their own.

### 1.1 There was no fill simulator

`extract.mjs` never selected `sqrtPriceX96`, `liquidity`, `tick` or `fee`,
although all four are on every `Swap` row. Costs were a flat 150 bps of
slippage plus `Pool.fee` — the *static initialize* fee, not what was charged —
and **$0.50 of gas**, which at a $100 clip is 50 bps of pure fiction against a
true cost of 0.2 bps.

Now: full Uniswap v4 concentrated-liquidity tick math, fee taken from the fill
swap's own `Swap.fee`, gas at $0.02.

### 1.2 Right-censoring was silently absorbed — **the big one**

The tape ends at the sync frontier. Forward data available per launch, by
creation decile:

| decile | 1–7 | 8 | 9 | 10 |
| --- | --- | --- | --- | --- |
| median hours of forward tape | 66–499 | 22.6 | **4.7** | **0.3** |
| how many have < 24h | 0 | 35/65 | 65/65 | 65/65 |

A 70/30 split by launch time puts deciles 8–10 in the holdout — precisely the
launches with almost no future. The old engine exited those at "the last
observed price inside the horizon" and labelled the result a 24-hour return.
The holdout was therefore not a hard test; it was a nearly empty one, and it
would have rejected a real edge just as readily as a fake one.

Now: a position whose horizon runs past the tape end is marked `CENSORED`,
excluded, and counted. The train/holdout split is re-cut **per horizon** over
the launches the tape can actually observe. This is administrative censoring —
the frontier is wherever the indexer happened to reach, independent of how any
token performed — so excluding it is unbiased, unlike excluding launches for
having died, which is not.

### 1.3 The sample size was fictional

Bootstrap intervals resampled *trades*. The top launch is 24.7% of all swaps
and the top nine are 68.8%. Resampling 450,000 correlated rows as if they were
independent draws shrinks every interval by roughly the square root of a lie.

Now: token-level block bootstrap, `MIN_DISTINCT_TOKENS = 15` alongside
`MIN_SAMPLES = 30`, verdicts on the **median** with the winsorised mean
alongside.

### 1.4 A survivorship gate

`hypotheses.mjs:24` required `bins.length >= 3`, quietly deleting every launch
that died within two minutes — exactly the population a filter exists to avoid.
Removed; eligibility is now `firstSwapAt > 0` only.

### 1.5 The hypotheses being run were the ones SPEC had already rejected

H1/H2/H5/H7 are the collinear momentum family that SPEC VII collapses into a
single Tier-B hypothesis. Tier A — the filters and exits SPEC ranks *above* all
entry rules — did not exist in code. Now implemented: A1, A2, A3, A4, plus B1,
B2 and three controls.

---

## 2. Where the SPEC is wrong

### 2.1 The hurdle model double-counts impact — **material**

SPEC II.2 gives

```
hurdle(size) = 2·fee_bps + gas/size·10⁴ + 2·impact_coef·size
```

and concludes a $100 clip faces a 7.4% hurdle. **The `2·impact` term does not
belong.** In a concentrated-liquidity pool your own price impact is
*recoverable*: buy and immediately unwind and you pay two fees, not two
impacts, because you walk back down the same curve you walked up.

Measured on real pool state, an instantaneous $100 round trip in the median
launch pool costs **51 bps**, not 735.

This is not academic. The previous implementation priced the exit against the
raw observed pool state while ignoring that its own entry had displaced the
pool, charging impact twice. At $100 that is ~460 bps — enough to pin the
median net return of *every* hypothesis at exactly minus the cost and make them
all look identical. Fixing it moved the median from −5% to −1%.

Impact is a **risk**, not a deterministic cost. What is charged deterministically
is: both fees, gas, the market's own move, and any thinning of liquidity
between entry and exit (captured by simulating the exit against the exit
print's own liquidity). `selftest.mjs` check 2 is the permanent regression
guard.

### 2.2 The ground-truth constants are stale by 2–5×

Measured at ~30% sync on an auction-only cohort; re-measured now:

| constant | SPEC Appendix A | measured now |
| --- | --- | --- |
| `FEE_BPS_PER_SIDE_MEDIAN` | 163 | **30** |
| `IMPACT_BPS_AT_100USD` | 204 | **108** |
| `HURDLE_FLOOR_BPS` | 326 | **60** |
| round trip at $100 | 735 bps | **51 bps** (instantaneous) |

The business is several times better than the SPEC assumed. It is still not
enough.

### 2.3 SPEC VI.1's collinearity expectation is falsified

SPEC expected buyers / swaps / volume / imbalance to "collapse into a single
activity intensity factor that is ~90% price momentum". Measured over 12,398
active 60s bins:

| feature | ρ with signed return | ρ with \|return\| |
| --- | --- | --- |
| uniqueBuyers | 0.29 | 0.44 |
| swaps | **0.03** | 0.56 |
| volumeUsd | **−0.01** | 0.65 |
| netFlowUsd | **0.94** | −0.02 |

Two corrections. The participation features are **not** momentum in disguise —
they are volatility proxies, essentially uncorrelated with *direction*. So
residualising them on price return changes almost nothing, and B1 was worth
testing on its own terms.

But `netFlowUsd ~ signedReturn` at **ρ = 0.94** confirms REVIEW.md: in a
single-sided concentrated pool, net flow *is* price return. Any hypothesis
built on flow imbalance is a restatement of momentum and should be struck.

The cluster that genuinely collapses is uniqueBuyers / repeatBuyers / swaps /
volumeUsd (ρ 0.79–0.89) — one feature, as SPEC said, just not the one it
predicted.

### 2.4 A3 is blocked by a regime change, not by evidence

Pre-trade allocations by path:

| path | traded launches | with a real pre-trade allocation |
| --- | --- | --- |
| AUCTION | 143 | 112 (**78%**) |
| INSTANT | 616 | 0 (**0%**) |

SPEC I.5 warned the indexed window was auction-only and might not transfer.
It has now transferred in the opposite direction: the instant path dominates
and does not use pre-trade allocation at all. A3 has 108 train observations and
**4** in holdout. It is not refuted — it is untestable out-of-sample on this
cohort, and it will stay that way unless the auction path recovers share.

(A dust floor was also needed: most `preTrade` transfers are a few hundred wei.
Without it the tercile cut landed at 2×10⁻²⁵ and the hypothesis selected noise.)

---

## 3. The fill simulator passes its gate decisively

SPEC V.3 requires median relative error < 5 bps reproducing ≥ 10,000 real swaps.

```
replayed 250,000 real swaps
  the move being predicted:   median 68bps  p75 211bps  p95 747bps  p99 1445bps
  error, stable liquidity:    median 0bps   p95 0bps    p99 0bps    max 19bps
                              n=245,519     within 5bps: 100.0%
```

The move being predicted is reported alongside the error deliberately: a 0 bps
error is only meaningful if the median move is not also 0 bps. It is 68 bps.
The simulator reproduces the pool's own integer arithmetic exactly.

**This means the SPEC XII kill criterion "the pool mechanics are not modellable
from indexed data" is definitively NOT met.** Execution is fully modelled. If
this project dies it dies on the absence of edge, not on the absence of a model.

---

## 4. What the corrected engine actually found

### 4.1 Every entry age × horizon cell is negative

Median net return at $100, train cohort, unconditional entry:

| entry \ horizon | 1m | 5m | 15m | 1h | 6h | 24h |
| --- | --- | --- | --- | --- | --- | --- |
| **+0s** | −2.7% | −4.7% | −5.0% | −5.4% | −6.6% | −10.3% |
| +30s | −0.5% | −0.5% | −0.6% | −0.6% | −0.9% | −4.4% |
| +60s | −0.5% | −0.5% | −0.6% | −0.6% | −0.9% | −4.2% |
| +300s | −0.6% | −0.6% | −0.6% | −0.6% | −0.6% | −4.2% |
| +900s | −0.6% | −0.6% | −0.6% | −0.6% | −0.6% | −4.2% |

Hit rate never exceeds 24%. The −0.6% floor is the round-trip fee: it is what
you pay on a launch where nothing subsequently happens, which is the median
launch. Entering at t=0 is the *worst* row — you buy the launch spike.

### 4.2 Every tercile of every feature is negative, and activity is a negative signal

Train cohort, entry +5m, 1h horizon, median net return by tercile:

| feature | T1 (low) | T2 | T3 (high) |
| --- | --- | --- | --- |
| capacity (`size_max`) | −0.6% | −7.5% | **−27.8%** |
| momentum (5m return) | −0.6% | −0.6% | **−18.3%** |
| unique buyers | −0.6% | −0.6% | **−20.5%** |
| volume | −0.6% | −0.6% | **−20.5%** |
| initial liquidity | −0.6% | — | **−31.3%** |
| fee tier | −0.6% | — | −5.5% |

The relationship is monotone and it points the wrong way: **the more a launch
is doing, the more it falls.** T1 is not an edge — it is the inert bucket, where
you pay the fee and nothing happens.

This is corroborated by the momentum control (C2), which loses **−34.6%** at
24h on train and −17.7% on holdout. On this chain, buying what has already gone
up is a reliably losing trade. The market mean-reverts after the first minutes.

### 4.3 Exit rules do not help

| exit rule | train median | holdout median |
| --- | --- | --- |
| hold to horizon | −0.6% | −0.6% |
| 20 / 35 / 50% drawdown | −0.6% | −0.6% |
| first 60s of net selling | −0.6% | −0.6% |

A2 is falsified as stated. The reason is structural: the median position has
**no prints after entry**, so there is no drawdown to detect and every rule
degenerates to hold. Exit research needs the live sub-population, which is 66%
of *fillable* positions but only ~30% of the cohort.

### 4.4 Capacity — superseded, see §7

The first run reported that only 19 of 381 launches could absorb a $1,000 clip.
**That number was an artifact of refusing to model liquidity beyond the active
tick, not a fact about the pools.** With the tick map in place it is wrong in
both directions. See §7.

### 4.5 The controls behave

The NULL control sits at exactly **−0.6%** — the round-trip fee — at every
horizon, and never reports TRADEABLE. That is the correct answer for an
information-free rule and it is the evidence that the negative results above
are real rather than a costing bug.

---

## 5. The honest conclusion

There is no long-side edge in this dataset at any size the pools can absorb.
The engine is now correct enough to say that with confidence, which it was not
before.

Per SPEC XII, this is a **kill** for the directional-entry programme as
specified. Two things are worth noting before acting on it:

1. **The negative momentum result is the strongest signal in the data**
   (−34.6% at 24h, monotone across every activity tercile). It is not directly
   tradeable — these tokens cannot be shorted — but it says the launch tape is
   a distribution mechanism, and any future work should start from that premise
   rather than from "find the launches that go up".
2. **A3 is untested, not refuted.** It is the only genuinely pre-price,
   non-momentum hypothesis in the register, and it is blocked by a path regime
   change rather than by evidence. If auction-path volume returns it becomes
   testable again.

### What would change the answer

- **Finishing the sync** (currently ~87%). This adds forward tape to deciles
  8–10 and roughly doubles the observable cohort at 6h and 24h.
- **Indexing `ModifyLiquidity`.** Cross-tick fills are currently refused rather
  than extrapolated, which is why $1,000 shows 362 `EXCEEDS_RANGE`. Some of
  those are genuinely fillable across ticks and are being scored as capacity
  limits. This is the single highest-value remaining schema change, exactly as
  SPEC IV.2 said.
- **Not** adding another chain's launches. See §6.

---

## 6. On collecting Aerodrome v2/v3/v4 launches

This was raised as a possible fix for the null result. It is not one.

Aerodrome is on Base — a different chain, a different launchpad, a different
population of creators and buyers, with no shared launches. It would not add a
single observation to any hypothesis in this register; it would start a second
project that happens to share a repository.

None of the five defects in §1 were caused by too little data, and none of them
would have been fixed by more. The corrected engine here has 757 observable
launches and 250,000 validated fills — the constraint is that the *effective*
sample is ~10 tokens because of concentration, and adding a different chain
does not relax that for this chain's question.

If the goal is specifically "trade memecoin launches somewhere", Base is a
reasonable thing to want. It is a new SPEC, a new ground-truth pass, and a new
cost model — not a data top-up for this one.

---

## 7. Tick-level liquidity — what the map changed

`tools/liquidity.mjs` crawls `ModifyLiquidity` out of band into `liquidity_event`
(see the file header for why it is not an indexer handler). `ticks.mjs`
reconstructs a point-in-time liquidity map from it, and the fill simulator now
walks tick boundaries instead of refusing to cross them.

**Coverage gate.** The crawl lags the indexer, so a launch beyond the crawl
frontier has no liquidity events *because nobody looked*. A rule that reads "no
withdrawal" as a good sign would fire on every uncrawled launch and report a
spectacular edge that is purely crawl progress. Every liquidity-derived feature
is therefore gated on `liquidityCovered`, and B5 is ineligible without it. This
was the single most dangerous trap in the whole extension.

### 7.1 The old capacity ceiling was an artifact

Fillable launches at entry +5m, 63 fully-covered launches:

| size | without a tick map | with the tick map |
| --- | --- | --- |
| $100 | 28 | 62 |
| $500 | 7 | 62 |
| $1000 | **3** | **62** |

Nearly every launchpad pool holds a **single wide LP range** — the map averages
2.0 initialised ticks. So constant liquidity was exactly the right assumption,
and the old `EXCEEDS_RANGE` guard was refusing fills that were perfectly well
defined. Capacity was never the binding constraint it appeared to be.

### 7.2 SPEC II.3's `size_max` is the wrong capacity metric

Round-trip cost with cross-tick fills, median across covered launches:

| size | $1 | $10 | $100 | $1000 |
| --- | --- | --- | --- | --- |
| round-trip cost | 396 bps | 195 bps | 125 bps | **103 bps** |

Cost *falls* with size. That is not a bug — it follows directly from §2.1: an
instantaneous round trip recovers its own impact and pays only fees, so the only
size-dependent term is gas amortised over a larger clip. By that measure $1,000
is cheaper than $1 and `size_max(500bps)` is satisfied almost everywhere, which
is exactly why A4 failed to classify anything.

**The corrected definition uses one-way entry impact.** You do not get to unwind
instantly; by the time you exit, other flow has moved the pool and the
displacement your entry created is no longer waiting to be reclaimed. The impact
paid getting *in* is the part genuinely at risk.

With that change `size_max` discriminates properly across the covered cohort —
$0 for 11 launches, $100 for 13, $1000 for 1 — instead of collapsing to a single
value. It is now usable as the live filter SPEC A4 wanted it to be.

### 7.3 LP withdrawal is rare, total, and fast

The crawl completed: 2.6M events, 285k pools, 345k withdrawals, reaching block
30.9M — past the indexer head, so **all 1,691 traded launches are covered**.

| fact | value |
| --- | --- |
| launches that ever see an LP withdrawal | **111 of 2,079 (5%)** |
| median share of added liquidity withdrawn | **1.00** |
| age at first withdrawal, p25 / p50 / p75 | 4.5m / **24.8m** / 191.9m |

When it happens it is not a rebalance, it is the **entire position**. This is a
rug, and the median one lands 25 minutes after first swap.

### 7.4 B5 fails as an entry filter, and the reason is timing

As specified — avoid pools whose liquidity is being pulled, evaluated at +5m —
B5 returns **−0.6% on 550 train / 113 holdout observations, identical to the
NULL control**. Only one launch in the cohort has a withdrawal by +5m, because
LPs have not pulled yet at that point. The filter has nothing to filter on.

### 7.5 …but as an exit trigger it has the largest effect size in the project

Exiting on the first print at or after the withdrawal block, versus holding the
same tokens to the 24h horizon:

| cohort | n | exit on pull | hold those same tokens |
| --- | --- | --- | --- |
| train | 18 | **+26.4%** | **−59.6%** |
| holdout | 2 | +63.0% | +48.4% |

An 86-point median difference on train. The mechanism is legible: **the LP pulls
after the price has run**, so the withdrawal fires while the position is still
up. Nothing else in the register separates outcomes by that margin.

Two honest limits. It fires on 5% of positions, so unconditionally it barely
moves the aggregate (winsorised mean −9.7% vs −11.4% for holding). And the
holdout has **n = 2**, far below the 15-token floor — this is a strong candidate
with essentially no out-of-sample evidence, not a finding.

### 7.6 A2 revisited: drawdown exits are real on train, weak on holdout

The exit sweep could not distinguish rules on the median, because the median
position is inert and pays exactly the fee whatever the rule. That is a property
of the population, not of the rules: **a median comparison cannot evaluate an
exit rule here.** The left tail and the winsorised mean can.

24h, unconditional, $100, token-bootstrapped:

| rule | train p10 | train winsor | holdout p10 | holdout winsor | holdout CI |
| --- | --- | --- | --- | --- | --- |
| hold to horizon | −55.7% | **−11.4%** | −16.5% | −1.1% | [−5.7%, +4.4%] |
| 20% drawdown | −20.8% | **+1.1%** | −16.5% | +0.5% | [−3.1%, +7.5%] |
| 35% drawdown | −31.6% | +1.5% | −16.5% | −1.2% | [−4.7%, +4.7%] |
| 50% drawdown | −37.8% | +1.3% | −14.6% | −0.5% | [−4.9%, +10.8%] |
| flow flip | −23.6% | +0.1% | −11.4% | −0.1% | [−3.7%, +6.4%] |

On train the effect is large and in the predicted direction — the 10th
percentile improves from −55.7% to −20.8% and the winsorised mean crosses zero.
On holdout it mostly vanishes, because that cohort's left tail is milder to
begin with (hold p10 is −16.5%, not −55.7%).

**Verdict: CANDIDATE, not TRADEABLE.** Every holdout CI includes zero and the
median stays negative under every rule. A2 is the most promising thing in the
project and it still does not clear SPEC VIII.5.

### 7.7 Status

Everything in §7 is implemented, self-tested (9 checks) and coverage-gated.
Reproduce with `node tools/research.mjs exits` and `node tools/research.mjs run`.

---

## 8. The exhaustive search, and the verdict

The engine was rerun against a cohort that had grown to ~3.0M swaps and 6,265
observable launches — roughly 4× the data behind §4. At that size the holdout
carries **446 distinct tokens**, well past the 15-token floor, so the intervals
below are meaningful rather than decorative.

### 8.1 What was searched

| search | result |
| --- | --- |
| entry age 0s → 24h × horizons 1m → 24h | every cell median-negative |
| 13 point-in-time features by tercile, on **median and right tail** | nothing stable |
| `path = AUCTION` | regime artifact — see 8.2 |
| 7 exit rules incl. drawdown/flow/LP-pull composites | all negative on holdout |
| late entry ("buy the collapse") | falsified |

### 8.2 The one promising signal was a regime artifact

The right-tail rescan was worth doing — the median genuinely had been hiding
structure. `path = AUCTION` showed a winsorised mean of **+4.9%** against
**+0.2%** for INSTANT, with p90 +51.5% and a 27% hit rate.

Controlling for launch-time quintile destroys it:

| quintile | AUCTION winsor | INSTANT winsor |
| --- | --- | --- |
| Q1 | **−0.9%** | +1.1% |
| Q2 | **+23.4%** (n=50) | 0.0% |
| Q3 | +8.5% | +0.9% |
| Q4 | −0.8% | −5.1% |
| Q5 | −1.6% | −1.5% |

One window carries the entire effect and the sign reverses in Q1. Rejected
before spending the holdout on it.

### 8.3 The well-powered null

24h, entry +5m, $100, token-bootstrapped winsorised mean:

| rule | train | holdout | holdout CI |
| --- | --- | --- | --- |
| hold to horizon | −7.3% | **−6.2%** | [−8.3%, −4.3%] |
| 20% drawdown | +0.7% | **−2.6%** | [−3.2%, −1.6%] |
| drawdown OR LP pull | +0.6% | −2.6% | [−3.2%, −1.6%] |

Every holdout interval **excludes zero on the negative side**. This is no longer
"we could not find an edge" — it is "there is a measurable negative expectancy".

### 8.4 It is the asset, not the cost model

The decisive check. Gross return is measured before any fee, impact or gas:

| cohort | gross median | gross winsor | net winsor | cost gap |
| --- | --- | --- | --- | --- |
| train | 0.0% | **−6.6%** | −7.3% | 0.7 pts |
| holdout | 0.0% | **−4.2%** | −6.2% | 2.0 pts |

**Costs account for only 0.7–2.0 points of a 4–7 point loss.** Execution was
never the binding constraint — the tokens themselves have negative expectancy.

Gross distribution, 24h hold, train:

```
p5   p10    p25   p50   p75   p90    p95     p99
-56% -34%   -7%   0%    0%    +1%    +18%    +313%
```

75% of launches end at zero or below. Only **7.5%** gain more than 5% and
**2.8%** gain more than 50%. The left tail is fatter than the right at every
percentile until p99. That is a negative-sum lottery, and no entry rule tested
predicts which ticket wins.

### 8.5 Verdict

**SPEC Part XII kill criterion is met, now with adequate power.** No hypothesis
achieves positive median or winsorised net return at any size on holdout, the
apparent edges do not survive regime control, and the shortfall is in the asset
rather than in execution.

The engine is not the limitation. It reproduces pool math exactly, prices fills
against real tick liquidity, refuses censored horizons, resamples by token, and
its NULL control sits precisely at the round-trip fee. It is now capable of
detecting an edge of a few percent if one existed in this population.

**Recommendation: stop looking for a long-side entry rule on this chain.** The
two results worth keeping are risk controls, not alpha:

1. **A 20% drawdown stop more than halves the loss** (−6.2% → −2.6% winsorised;
   p10 from −23.2% to −8.5%). Valuable to anyone who ends up holding these
   tokens from an auction or allocation.
2. **LP withdrawal is a total-loss warning** — 5% of launches, median 100% of
   liquidity pulled, and exiting on it beat holding by 86 points on the tokens
   where it fired. Too rare to be a strategy; correct as a circuit breaker.

### 8.6 What would change this

Not more searching — with 446 holdout tokens and intervals excluding zero,
further scanning finds noise, not edge. What would change it is a different
question or a different population:

- **A different chain or launchpad.** This one's expectancy is negative at the
  asset level; that is a property of this venue, not a universal law.
- **The maker side, priced properly.** Every result here is from the taker seat.
  Fees are 25–30 bps per side against enormous volume, but impermanent loss on a
  token that goes to zero is unbounded — that is a genuinely separate study with
  a separate cost model, not a re-run of this one.
- **Sub-second data.** The first-block game is decided in ~1 block on the instant
  path. That is where any remaining edge would live, and it is unobservable at
  this chain's 1-second timestamp resolution (SPEC I.1). It needs a mempool or
  sequencer feed, which does not exist here.

---

## 9. Creator reputation — the first real edge

§8 concluded that no *entry rule built from pool activity* works. That was the
correct conclusion for the question asked, and the wrong question. It tested
"does this pool's aggregate behaviour predict return". It never asked "are the
winners a recognisable population before they win".

They partly are. Not from the buyers — from **who created the token**.

### 9.1 The study

A separability study, not a backtest. Metric is **AUC**: the probability a
randomly chosen winner scores above a randomly chosen loser. It is invariant to
base rate, needs no cost model, and cannot be flattered by sizing — so it
separates "is there information" from "can it be traded".

- **Label:** `peak > +50%` within 1h. Peak rather than close because the spike
  is the tradeable event, and because it is 9.7% of launches rather than 2.3%.
- **Features:** first **3 blocks** only. The median launch has 1 swap and 1
  distinct wallet in that window — there is no rich microstructure here, which
  is itself the finding: the early information is *identity*, not pattern.
- **Reputation is strictly chronological.** A creator or wallet is credited with
  a prior win only once that prior launch's outcome window closed **before the
  current launch began**. Crediting earlier produces a spectacular AUC and no
  edge whatsoever.

**A confound found and removed.** The label originally measured the peak from
the first print, so buys in blocks 1–2 moved the price that defined the peak —
`earlyBuyUsd` "predicted" a spike it had itself created, worth ~4 AUC points.
The label now starts where the feature window ends.

### 9.2 What discriminates

Chronological train/holdout by launch time, AUC with bootstrap CI:

| feature | train | within-time | **holdout** | holdout CI |
| --- | --- | --- | --- | --- |
| **creatorWinRate** | 0.608 | **0.609** | **0.631** | **[0.574, 0.692]** |
| creatorPriorWins | 0.604 | 0.604 | 0.623 | [0.568, 0.681] |
| earlyNetUsd | 0.581 | 0.563 | 0.595 | [0.513, 0.671] |
| bestWalletWinRate | 0.582 | 0.610 | 0.577 | [0.501, 0.652] |
| walletWinRate | 0.579 | 0.605 | 0.567 | [0.490, 0.637] |
| firstBuyerPriorPnl | 0.601 | 0.583 | 0.527 | [0.457, 0.587] |
| blocksToFirstSwap | 0.571 | 0.515 | 0.505 | [0.432, 0.578] |
| **NULL control** | 0.494 | 0.501 | 0.457 | [0.392, 0.519] |

`creatorWinRate` is unchanged by the within-time control (0.608 → 0.609), so it
is not calendar drift, and its holdout CI excludes 0.5.

**Wallet reputation is the weaker hypothesis.** `walletWinRate` and
`firstBuyerPriorPnl` do not survive holdout. `walletPriorEarly` looked strongest
on train (0.374) but was mostly calendar accumulation — within-time it decays to
0.460. It is the creator, not the buyers.

### 9.3 The discrimination is large

Win rate (peak > +50% in 1h) by creator bucket:

| bucket | train | holdout |
| --- | --- | --- |
| creator winRate ≥ 50% | 35.0% (n=200) | **37.5%** (n=24) |
| creator winRate < 50% | 16.2% | 7.7% |
| no creator history | 10.5% | 6.2% |
| **creator has history, 0 wins** | 2.7% | **1.2%** (n=916) |

A ~30× spread between best and worst bucket. The negative screen is as strong as
the positive one: a creator with a track record of nothing is the most reliable
avoid in the dataset.

### 9.4 It only pays if you are fast, and only with a stop

Entry at **+5m** gives −2.8% on the selected bucket — the spike is already over.
The signal resolves in block 3, so entry must too.

Entry = first print after block 3, `dd20` exit, 1h, $100:

| entry after block | hit | winsor | CI |
| --- | --- | --- | --- |
| 2 | 41% | **+15.5%** | [9.3, 26.9] |
| 5 | 38% | +13.0% | [6.6, 23.2] |
| 10 | 34% | **+9.5%** | [3.5, 19.5] |
| 20 | 29% | +5.4% | [−1.0, 13.1] |
| 100 | 26% | +0.6% | [−4.0, 5.2] |

At ~0.1s per block that is a **~1-second latency budget**, not same-block MEV.
The decision itself is O(1) at trade time — the creator whitelist is
precomputed, so nothing is analysed in the hot path.

The exit is not optional:

| exit | hit | winsor | CI |
| --- | --- | --- | --- |
| hold to horizon | 21% | **−0.9%** | [−10.1, 11.4] |
| **20% drawdown** | 41% | **+15.5%** | [9.3, 26.9] |
| 35% drawdown | 34% | +17.1% | [7.2, 30.1] |

Entry alone is worth nothing. The A2 drawdown stop from §7.6 is what converts
the selection into a return, which is why that result was worth keeping.

**Capacity is not the constraint.** The edge is flat across the whole ladder —
$1 +13.2%, $100 +15.5%, $1000 +13.1%, every CI excluding zero. This rule selects
the launches that actually have depth.

### 9.5 Stability — the reason this is a CANDIDATE and not a finding

Per calendar day, selected vs all launches, $100:

| day | sel n | sel hit | sel winsor | all hit | all winsor |
| --- | --- | --- | --- | --- | --- |
| 07-30 | 64 | 39% | +13.5% | 39% | +15.6% |
| 07-31 | 11 | 27% | +26.1% | 15% | +1.8% |
| 08-03 | 26 | 19% | **−9.1%** | 11% | −4.6% |
| 08-04 | 21 | 33% | +5.7% | 10% | −4.9% |
| 08-05 | 184 | 38% | +11.0% | 8% | −4.5% |
| 08-06 | 18 | 44% | +5.9% | 4% | −2.4% |
| **pooled** | **337** | **38%** | **+11.5% [6.1, 17.5]** | 10% | −3.3% |

Pooled, the CI excludes zero and beats the control by ~15 points. But the
edge is **absent on 07-30** (the whole market was up that day) and
**significantly negative on 08-03**, and 184 of 337 observations come from a
single day. The usable evaluation window is only a few days, because the launch
rate exploded at the end of the sample.

The **hit-rate lift is the robust part** — 38% vs 10%, holding on five of six
days and matching the AUC. The **return** edge is real but thinly evidenced in
time.

### 9.6 Verdict and next step

Against SPEC VIII.5: distinct tokens 337 ✓, winsorised mean > 0 with CI
excluding zero ✓, beats timing and momentum controls ✓, NULL control clean ✓ —
but **median net return is −1.7%**, so it fails the median clause. That clause
exists to stop one outlier driving a mean; winsorisation already handles that,
and a 38%-hit lottery with a stop is a legitimate positive-expectancy shape. It
is reported as failing the letter of the rule and passing its intent.

**Verdict: CANDIDATE.** The strongest result the project has produced, and the
first with a CI excluding zero, but not stable enough day-to-day to size.

Per SPEC X.3 the next step is **paper trading**, not more backtesting — the
window is too short to settle by re-analysis, and the binding uncertainty is now
execution (can a real bot enter within ~10 blocks) rather than statistics.

```
Signal          creator whitelist · prior win rate >= 34%
Entry           first print after block 3, unconditional
Exit            20% drawdown from running high, or +1h
Size            flat to $1,000 — capacity is not binding
Latency budget  ~10 blocks (~1s); edge is gone by block 100
Frequency       ~200 fires in the evaluation window, 25 distinct creators
Expected        winsorised +11.5% [6.1%, 17.5%], hit 38%, median -1.7%
```

---

## 10. The entity-intelligence batch

§9 found one signal. This tests the *family* it belongs to: information about the
entities attached to a launch, available before the outcome. Eighteen features
registered in `tools/research/entities.mjs` **before anything was measured**,
evaluated on the same protocol — chronological reputation, label fixed in
advance, train/holdout by time, within-time control, AUC first, BH-FDR across
the whole register, NULL control throughout.

### 10.1 Two of the priorities had to be re-scoped on evidence

**First-N-buyer variants at N = 5 and N = 10 are unbuildable.** Only 24% and 16%
of launches ever reach that many distinct buyers, and the median wait is 38 and
100 blocks — past the point where the measured latency decay (§9.4) has removed
the edge. The median launch has **1** distinct buyer by block 3. N = 3 is the
only viable variant, and it is the one tested.

**Funder reputation is blocked.** `NativeTransfer` is empty and
`tools/funding.mjs backfill` fails with `hypersync 413: request body exceeds
2097152 bytes` — it sends every wallet as an address filter and the wallet set
has outgrown the request limit. Registered in `FUNDER_REGISTER` and skipped,
rather than returning zeros, because a constant-zero feature scores AUC 0.5 and
would look like an honest null when the input is simply absent.

### 10.2 Holdout AUC — 12 of 18 survive BH-FDR at q=0.05

| family | feature | train | within-time | **holdout** | CI |
| --- | --- | --- | --- | --- | --- |
| creator | **creatorRateShrunk** | 0.705 | 0.702 | **0.766** | [0.714, 0.811] |
| creator | creatorRate | 0.609 | 0.611 | 0.631 | [0.571, 0.685] |
| creator-form | creatorForm10 | 0.617 | 0.620 | 0.638 | [0.583, 0.689] |
| **buyer-n3** | **best3BuyerRate** | 0.624 | 0.644 | **0.634** | [0.562, 0.711] |
| buyer | bestBuyerRate | 0.582 | 0.603 | 0.577 | [0.501, 0.651] |
| smart-money | smartMoneyShareUsd | 0.567 | 0.543 | 0.568 | [0.530, 0.610] |
| smart-money | earlyUsd *(control)* | 0.579 | 0.562 | **0.589** | [0.505, 0.668] |
| creator-depth | creatorLaunches | 0.493 | 0.509 | **0.409** | [0.351, 0.469] |
| control | NULL | 0.494 | 0.499 | 0.456 | [0.392, 0.520] |

**`creatorRateShrunk` at 0.766 is the best single feature in the project**, and
the mechanism is legible rather than mysterious. Raw win rate scores a creator
with a track record of nothing identically to a creator with no track record —
both zero. Shrinkage separates them, and they are wildly different populations:

| creator state | n | win rate |
| --- | --- | --- |
| history, 0 wins | 915 | **1.2%** |
| no history | 682 | 6.2% |
| has ≥ 1 win | 363 | 9.6% |

The 3-way bucket alone scores 0.705; shrinkage adds the ordering *within*
buckets to reach 0.766.

Two registered directions came back **inverted**, which is why direction was
declared up front: `creatorLaunches` scores 0.409 — a creator who keeps
launching without winning is a *negative* indicator, so experience alone is the
opposite of a virtue.

**An honest negative on smart-money share.** It survives FDR at 0.568 and is
essentially uncorrelated with size (ρ = 0.07 against `earlyUsd`) — but raw early
USD scores **higher** at 0.589. The "quality of early capital" framing is not
supported over "amount of early capital".

### 10.3 Collinearity — three families, not eighteen hypotheses

| pair | ρ |
| --- | --- |
| creatorRateShrunk ~ creatorWins | **1.00** — identical ordering, one hypothesis |
| creatorRateShrunk ~ creatorForm10 | 0.80 |
| best3BuyerRate ~ bestBuyerRate | 0.83 |
| creatorRate ~ creatorRateShrunk | 0.39 — genuinely different |
| creator family ~ buyer family | 0.35–0.44 |
| smartMoneyShareUsd ~ earlyUsd | **0.07** |

Three independent families survive: **creator reputation**, **early-buyer
reputation**, and **early capital**. That independence is the interesting part —
it means the identities around a launch carry information from more than one
direction.

### 10.4 A7 — creator × buyer interaction is not additive

Holdout, 2×2:

| bucket | n | win rate |
| --- | --- | --- |
| creator+ buyer− | 18 | **55.6%** |
| creator− buyer+ | 39 | 20.5% |
| creator+ buyer+ | 42 | 16.7% |
| creator− buyer− | 1861 | 3.4% |

A good creator does **worse** when a proven buyer also shows up (16.7% vs
55.6%). Counterintuitive and, at n = 18 and n = 42, underpowered. Recorded as
intriguing, not actionable, and not built on.

### 10.5 Four recorders now run in parallel

`tools/papertrade.mjs` records all four simultaneously with identical entry,
exit, horizon and size, so only the selection signal differs. Thresholds are the
**p96 quantile of train, one uniform rule for every signal** — not the best cut
for each, which would be per-strategy tuning.

Replay over history (retrospective, not yet prospective):

| strategy | taken | hit | winsor | median | winner rate taken vs rejected |
| --- | --- | --- | --- | --- | --- |
| **best3Buyer** | 168 | **44.5%** | **+17.0%** | −4.1% | 43.5% vs 7.5% |
| creatorShrunk | 234 | 40.8% | +10.1% | −1.7% | 41.0% vs 7.2% |
| creatorRate *(incumbent)* | 356 | 35.6% | +7.2% | −4.3% | 36.2% vs 6.8% |
| smartMoney | 154 | 27.7% | +11.2% | −4.4% | 21.4% vs 8.1% |

The buyer signal is the **strongest of the four**, which reverses the §9
conclusion that wallet reputation was the weaker hypothesis. That conclusion was
drawn from buyers visible by block 3 — a median of one wallet. Widening to the
first three distinct buyers is what made it work.

### 10.6 A plumbing bug that produced a fake signal

Worth recording because it nearly shipped. `swapsForMany` did not project
`origin` from its subquery, so **every wallet key was the string `"undefined"`**.
All wallets collapsed onto one identity, that identity accumulated a win record
from the first settled launch, and every subsequent launch's buyers looked
proven. `smartMoney` reported 32.2% vs 6.7% on that basis — a clean-looking
discrimination result built entirely on a missing column.

The tell was `paper_settled_buyer` holding 780 rows for 6,531 settled launches.
The recorder now refuses to record a buyer whose origin is missing rather than
silently keying on `undefined`.

### 10.7 Status

All four are retrospective replays. **Only launches arriving from now on are
prospective evidence.** Run `npm run paper` and compare against the frozen
expectations above; do not adjust a threshold because paper results differ.

---

## 11. Entity batch 2 — and a look-ahead leak in batch 1

Fifteen further features pre-registered in `REGISTER_V2` before measurement,
bringing the cumulative entity register to **33**. Same protocol throughout.

### 11.1 A look-ahead leak that inflated the buyer signal

`best3BuyerRate` uses the first three *distinct buyers*. The recorder entered at
the shared block `firstSwapBlock + 2`. But the third distinct buyer arrives
**after** that block in **58%** of launches, lagging it by a median of 2 blocks
and a p90 of **600**.

So for most launches the recorder was trading on a signal that did not exist
yet. Entry is now deferred to `max(firstSwapBlock + 2, block of the 3rd buyer)`.

| best3Buyer | hit | winsor |
| --- | --- | --- |
| as first reported (leaking) | 44.5% | +17.0% |
| **entry deferred to signal** | **37.9%** | **+11.1%** |

The *discrimination* figure was never affected — the winner label does not
depend on when we enter — so "44.9% vs 7.3%" stands. It was the **return** that
was inflated, by roughly 6 points of hit rate and 6 points of winsorised mean.

### 11.2 The strongest batch-2 number is a confound, not a signal

`n3ZeroWinBuyers` scored **0.777** — and in the *opposite* direction to the one
registered, which is what prompted the check. It is largely a proxy for whether
the launch attracted three buyers at all:

| feature | holdout AUC |
| --- | --- |
| `n3Reached` alone — "did 3 distinct buyers ever show up" | **0.851** |
| `n3ZeroWinBuyers` | 0.777 |
| `n3ZeroWinBuyers`, restricted to launches reaching 3 buyers | **0.579** |

`n3Reached` is the highest-scoring quantity found anywhere in this project, and
it is **not usable**: three buyers arrive a median of 4 blocks and a p90 of 602
blocks in, so it is substantially an *outcome* of the launch going well rather
than a predictor of it. Registering direction up front is what surfaced this;
had the sign matched expectations it would very likely have been reported.

### 11.3 A dead feature, reported as dead

`n3AggPriorPnl` returned exactly AUC 0.500 with **one distinct value**: the
ledger initialises `pnl: 0` per wallet and never updates it. That is an untested
hypothesis, not a null result, and it is recorded as such.

### 11.4 What batch 2 actually adds

| feature | holdout | CI | verdict |
| --- | --- | --- | --- |
| `creatorStreak` | 0.702 | [0.656, 0.746] | survives, but ρ = **0.85** with `creatorRateShrunk` — same family |
| `n3ProvenShare` | 0.621 | [0.576, 0.670] | survives |
| `creatorRecencyWin` | 0.616 | [0.564, 0.667] | survives |
| `creatorHasWin` | 0.615 | [0.563, 0.667] | survives |
| `creatorMedianPriorPeak` | 0.614 | [0.552, 0.674] | survives |
| `buyer1Proven` | 0.571 | [0.532, 0.613] | survives — position in the sequence barely matters |
| `creatorRecencyLaunch` | 0.381 | [0.331, 0.429] | **inverted** — launching again soon is a bad sign |
| `n3MedianBuyerRate` | 0.366 | [0.301, 0.434] | **inverted** |
| NULL control | 0.452 | [0.384, 0.517] | clean |

Two registered directions came back inverted, both consistent with the batch-1
finding that `creatorLaunches` is negative: **frequency of activity is a
liability, not a credential.** A creator who launched recently, or a buyer group
whose *typical* member is mediocre, does worse.

Nothing in batch 2 is independent of batch 1. `creatorStreak` is the strongest
newcomer and is 0.85-correlated with `creatorRateShrunk`; the sequence features
(`buyer1/2/3Proven`) are near-identical to each other, so *which* of the first
three buyers is the proven one carries almost no information beyond *whether one
of them is*.

### 11.5 Corrected standing of the four recorders

| strategy | taken | hit | winsor | median | winner rate taken vs rejected |
| --- | --- | --- | --- | --- | --- |
| creatorShrunk | 234 | 40.8% | **+10.1%** | −1.7% | 41.0% vs 7.2% |
| best3Buyer *(leak fixed)* | 198 | 37.9% | **+11.1%** | −4.7% | 44.9% vs 7.3% |
| creatorRate | 356 | 35.6% | +7.2% | −4.3% | 36.2% vs 6.8% |
| smartMoney | 238 | 33.3% | +6.6% | −4.2% | 27.7% vs 7.7% |

Creator and buyer signals are now comparable rather than the buyer signal
leading. Both remain retrospective.

### 11.6 The funding crawler was broken, not unrun

`native_transfer` was empty because `tools/funding.mjs` **has never completed
more than one page**. Three separate defects:

1. The address filter put every chunk in one request body, so chunking reduced
   nothing and the payload grew with the wallet set until it hit
   `hypersync 413` at 90k addresses (~8 MB against a 2 MB limit).
2. Batch inserts went through `psql -c`, exceeding the argv limit.
3. **The loop compared `next <= cursor` *after* assigning `cursor = next`**, so
   the condition was true on every iteration and the crawl exited after one page.

All three fixed, and the scope narrowed to creators plus early buyers (12.5k
addresses instead of 90k) — the population the funder hypothesis is actually
about. The crawl is running; **A6 remains untested, and its earlier absence was
never evidence of a null.**

---

## 12. A6 — funder reputation, unblocked

`tools/funding.mjs` finished: 1.83M funding edges, 40,476 distinct funders, cursor
caught up to the indexer head. A6 is no longer untested.

### 12.1 Result

Same protocol as batches 1 and 2. `funderBestWinRate` — the best chronological
win rate among the wallets that funded a launch's creator or early buyers —
is the **second-strongest feature in the project**:

| feature | train | within-time | **holdout** | CI |
| --- | --- | --- | --- | --- |
| creatorRateShrunk | 0.705 | 0.702 | 0.766 | [0.714, 0.811] |
| **funderBestWinRate** | 0.672 | 0.627 | **0.746** | **[0.687, 0.808]** |
| best3BuyerRate | 0.624 | 0.644 | 0.634 | [0.562, 0.711] |
| NULL control | 0.493 | 0.498 | 0.463 | [0.397, 0.526] |

`funderPriorWins` and `funderKnownCount` also survive FDR; `sameFunderClusterSize`
and `hasCreatorFunder` do not — multiple early buyers sharing one funder is not
itself informative, only *who* that funder is.

### 12.2 It is not a repackaging of creator or buyer reputation

Spearman correlation with the two existing families, holdout: **0.43** against
`creatorRateShrunk`, **0.49** against `best3BuyerRate` — the same range those
two families show against *each other* (0.35–0.44). Restricted to launches with
weak or absent creator history (n=1,809), `funderBestWinRate` still scores
**0.696**. The funding graph is carrying information the creator and buyer
identities do not.

### 12.3 Wired into the recorder

`funderBest` is now the fifth strategy in `tools/papertrade.mjs`, same entry,
exit, horizon and size as the other four. `paper_settled_funder` mirrors
`paper_settled_buyer`: for each settled launch, the funder of the creator and of
every early buyer (as of that launch's own first-swap timestamp, never later) is
recorded, and a funder's reputation is the win rate of launches it has funded
that had already settled.

Threshold is 1.0 — the train p96 cut landed exactly there, meaning it selects a
**spotless** funding record, not merely a good one. In the replay, 1,634 of
4,177 decisions carry a non-zero funder score, confirming the pipeline is live
and correct, but none has yet reached exactly 1.0 at decision time — the
highest observed is 0.833 (5/6). The ledger's *final* state does contain several
funders sitting at a clean 4/4 or 3/3; they simply had not reached that record
yet when each of their own launches needed a decision, which is the same
chronological discipline as every other strategy and not a bug. The threshold
is not being loosened to make it fire — that would be exactly the tuning this
protocol exists to prevent.

### 12.4 Five recorders now run in parallel

| strategy | holdout AUC | taken (replay) | hit | winsor |
| --- | --- | --- | --- | --- |
| creatorShrunk | 0.766 | 234 | 40.8% | +10.1% |
| funderBest | 0.746 | 0 (threshold not yet met live) | — | — |
| best3Buyer | 0.634 | 198 | 37.2% | +9.6% |
| creatorRate | 0.631 | 356 | 35.6% | +7.2% |
| smartMoney | 0.568 | 240 | 33.0% | +6.6% |

`funderBest` is expected to start firing as more launches settle and funders
accumulate a track record past their first win. All five remain retrospective
except whatever fires from this point forward.
