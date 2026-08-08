# Research harness

A machine for answering one question, repeatedly:

> If I had followed this exact rule over every launch on this chain, with
> realistic fills and costs and no knowledge of the future, what would have
> happened?

It does not trade. It does not connect to a wallet. Each hypothesis comes back
**+EV**, **-EV**, **inconclusive**, or **insufficient evidence**, and the last
two are the usual honest answers.

```bash
npm run research:selftest   # validate the harness — no database needed
npm run research:list       # what hypotheses exist
npm run research            # run them all, train + holdout
node tools/research.mjs run H3 H4 --json out.json
```

Needs the Envio indexer running and synced (`npm run envio:dev`), or
`DATABASE_URL` pointed at a host with the same schema. Connection handling is
inherited from `tools/analytics.mjs`.

---

## Why this exists rather than "just trade it and see"

Manual trading measures two things at once: whether the hypothesis is right,
and whether you followed it. If exits move, positions get sized by conviction,
or a loss gets held rather than cut, the resulting PnL cannot separate the two —
and the answer you actually need is about the first one.

Separating them costs nothing here. The rule decides everything: fixed size,
predefined exit, no intervention, no deleting the bad trades. What survives is a
statement about the market. What doesn't, you found out cheaply.

---

## The four ways a crypto backtest lies

Every one of these produces a confident, beautiful, untradeable number. Each is
handled explicitly, and the self-test asserts three of them still bite.

### 1. Look-ahead

The seductive version on this codebase is smart money. `wallet_pnl` computes
wallet profitability over **all** history — including the trade you are trying
to predict. Condition on it and you're selecting wallets that were right about
this token because they were right about this token.

So `features.mjs` rebuilds realized PnL incrementally, in global chronological
order, and every swap carries `priorRealizedPnl` — the wallet's profit from
trades that had already settled at that instant, and nothing after. Same
weighted-average cost basis as `analytics.sql`, played forward instead of
aggregated at the end.

Signals read `bins[0..k]` when firing at minute `k`. Reading the whole array and
choosing the best moment is the mistake this whole file exists to prevent.

### 2. Non-causal fills

You cannot buy at the price that told you to buy. Entry is the first swap
**strictly after** the trigger timestamp, and if no such swap exists the trade
is recorded as unfilled rather than quietly dropped — a rule that mostly cannot
be filled needs to be visible as such.

### 3. Survivorship

The cohort deliberately includes launches that died. They are the denominator.
Filtering to `hasTraded` or to launches with meaningful volume tells the
backtest the answer before it starts.

### 4. Overfitting

The split is by **launch time**, not random — two launches minutes apart share a
market regime, so a random holdout isn't out-of-sample in any way that matters.
Tune on train, read the number off holdout, never the reverse.

The output distinguishes two failures that look alike:

- *holdout too small to confirm or refute* — collect more launches.
- *train survives, holdout refuses* — that's overfitting, not an edge.

---

## Costs

Defaults are deliberately pessimistic; override with env vars.

| assumption | default | env |
| --- | --- | --- |
| slippage per side | 150 bps | `RESEARCH_SLIPPAGE_BPS` |
| pool fee per side | the pool's own fee, else 100 bps | `RESEARCH_FEE_BPS` |
| gas per round trip | $0.50 | `RESEARCH_GAS_USD` |
| position size | $100 fixed | `RESEARCH_POSITION_USD` |
| sample floor | 30 trades | `RESEARCH_MIN_SAMPLES` |
| "smart" wallet threshold | $1,000 realized | `RESEARCH_SMART_PNL_USD` |

Fixed sizing is on purpose: it keeps EV per trade interpretable and stops one
lucky fill from carrying the mean.

**Exits are reported two ways.** Optimistic marks the exit at the last observed
price in the horizon. Pessimistic writes off any position that saw fewer than
three prints after entry as a total loss, because a token that stopped trading
could not have been sold at screen price — the same fiction `wallet_token_pnl`
caps with 24h volume. A rule is only called +EV when both agree. When they
don't, the output says which one is carrying it.

---

## Reading a verdict

```
6h:
  train    n= 147  mean 9.5%  med 12.0%  hit 61.2%  CI[7.2%, 11.8%]  base 5.1%  → +EV
  holdout  n=  61  mean 5.0%  med -2.7%  hit 47.5%  CI[1.8%, 8.3%]   base 2.0%  → +EV
```

- **base** is the same cohort entered *unconditionally at the signal's own
  median trigger minute*. Signal and control differ only in when they were told
  to buy. A rule that beats zero but not base isn't a rule — it's beta.
- **CI** is bootstrapped, not a t-interval. Launch returns are violently
  non-normal (most small negatives, occasional +900%), so any normal
  approximation is nonsense.
- **mean above, median below zero** — as in the holdout row here — means a few
  large winners are carrying it. That's a real edge shape for launchpad trading,
  but position sizing and sample size matter far more than the headline mean.
- **NULL control** runs on every invocation and must come back inconclusive. If
  it ever reports +EV, the harness is broken and every other number in that run
  is void.

---

## The hypotheses

Each is a claim that can be wrong — that's the only requirement. Thresholds are
first guesses, not tuned values.

| id | claim |
| --- | --- |
| H1 | Unique buyers per minute doubling |
| H2 | Buy/sell ratio above 2x for three consecutive minutes |
| H3 | Auction net demand doubling with bidder growth (pre-pool) |
| H4 | First entry by a wallet already up >$1k |
| H5 | Repeat buyers exceed new buyers in a minute |
| H6 | Pool filled within 50 blocks of going live |
| H7 | Volume rising while price is flat |
| NULL | Control — carries no information, must stay inconclusive |

Notes on three of them:

**H3 is the one with the most room.** It's the only genuinely pre-price signal
on this chain. On the instant path (828 of 1,371 launches) creation, pool init
and liquidity are atomic — there is no window between "created" and "tradeable"
to detect, so state detection has nothing to catch and it's a latency game. The
auction path (606 launches) is where committed capital is observable before a
pool exists at all. That's the largest possible head start here.

**H4 is the corrected "smart money is buying."** If it comes back inconclusive,
that *is* the finding: profitable wallets are confirming moves, not causing
them, and the ranking they're drawn from is a scoreboard rather than a signal.

**H7 is "hidden accumulation"** — the one idea from the attention-engine framing
that survives contact with this chain, because it needs no off-chain data. The
other two states in that framing ("organic breakout", "artificial hype") both
describe moves already underway and both require a social feed.

### Adding your own

`tools/research/hypotheses.mjs`. Implement `eligible(tl)` and `trigger(tl)`,
export it, add it to `ALL`. `trigger` must only read `bins[0..k]` when returning
minute `k`.

Available per bin: `buys`, `sells`, `buyUsd`, `sellUsd`, `volumeUsd`,
`uniqueBuyers`, `newBuyers`, `repeatBuyers`, `smartBuyers`, `lastPrice`,
`cumUniqueBuyers`, `cumVolumeUsd`. Auction bins carry `submits`, `exits`,
`netUsdDelta`, `cumNetUsd`, `cumUniqueBidders`.

---

## Self-test

```bash
npm run research:selftest
```

A backtester is a machine for producing confident numbers, which makes a broken
one worse than none — it's persuasive. Four checks, all on generated fixtures,
no database:

1. **Planted edge is recovered** — a signal that genuinely precedes a move in
   the fixtures must be found.
2. **Null control stays null** — an information-free signal must not report +EV.
3. **Fills are causal** — trigger on a swap's exact timestamp, get filled on the
   *next* print.
4. **Smart-money is chronological** — a wallet that makes its money late reads
   as $0 profit early. This is the check that catches a `wallet_pnl` join
   sneaking back in.

`node tools/research.mjs run --synthetic` runs the full pipeline on those same
fixtures. Useful for exercising the plumbing; the verdicts are artifacts of the
generator and mean nothing about the market.

---

## What this can and cannot tell you

It can tell you whether a stated rule would have made money on **the launches
this chain has already produced**, net of realistic costs, without cheating.

It cannot tell you the rule will keep working. Two specific reasons here:

- **Regime.** pools.trade is still a "coming soon" page. Every launch in this
  dataset predates the launchpad's public front end. If it goes live broadly and
  volume rises by an order of magnitude, thresholds fit on today's tape may not
  transfer, and the composition of who is trading will change.
- **Decay.** Edges in public on-chain data erode as more people watch for them,
  and faster if access is sold. Productizing a working signal teaches your
  competitors what to watch.

A holdout-surviving result is a reason to run a small, rules-only, real-money
test — not a reason to size up. This is research tooling, not financial advice.
