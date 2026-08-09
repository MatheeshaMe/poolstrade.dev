# Ground truth — measured, not assumed

**Chain:** Robinhood Chain (4663), Uniswap v4 launchpad  
**Measured at:** ceiling block `26,926,382`  
**Tape ends:** 2026-08-03T17:02:19.000Z  
**Generated:** 2026-08-08T07:07:14.952Z

Regenerate with `node tools/research.mjs truth`. Every figure below is a
query result at the stated block, not a carried-over constant. The indexer is
still syncing, so these move; SPEC Part I was measured at ~30% sync and
several of its numbers are now materially wrong.

---

## 1. Population

| fact | value |
| --- | --- |
| launches | 1,115 |
| launches that ever traded | 654 (**58.7%**) |
| observation span | 25.8 days |
| launch rate | 43.3 / day |
| tradeable launches / day | **25.4** |

### By path — these are two different markets

| path | launches | traded | traded % | blocks to first swap (p50) |
| --- | --- | --- | --- | --- |
| AUCTION | 566 | 135 | **23.9%** | 26 |
| INSTANT | 513 | 511 | **99.6%** | 1 |
| UNKNOWN | 36 | 8 | **22.2%** | — |

SPEC I.5 warned that the indexed window held **zero** instant-path launches and
that thresholds fitted on the auction era might not transfer. That warning has
now fired: the instant path is present, trades at essentially 100%, and fills
in ~1 block. Pooling the two paths averages a market that always trades with
one that trades a quarter of the time.

## 2. Concentration — the statistical fact that governs sample size

| fact | value |
| --- | --- |
| launches with any swap | 751 |
| top 1 launch's share of all swaps | **24.8%** |
| top 2 | 39.3% |
| top 9 | **67.5%** |
| top 20 | 81.8% |

**You do not have 723,825 swaps of evidence.** Every
interval in this project resamples *tokens*, never trades.

## 3. Execution cost

| fee actually paid (`Swap.fee`, pips) | p25 | p50 | p75 |
| --- | --- | --- | --- |
| | 2899 | **3000** | 10000 |

Median **30.0 bps per side**.

| static `Pool.fee` | pools | swaps | median paid |
| --- | --- | --- | --- |
| 2500 | 550 | 273,157 | 2899 |
| 10000 | 67 | 211,597 | 10000 |
| 3000 | 42 | 131,543 | 3000 |
| 0 | 93 | 16,411 | 0 |
| 40000 | 5 | 9,580 | 40000 |
| 21000 | 1 | 7,363 | 21979 |
| 30222 | 2 | 7,025 | 30222 |
| 46900 | 1 | 6,827 | 47854 |
| 20000 | 4 | 5,472 | 20000 |
| 11000 | 1 | 5,430 | 11000 |

Static and paid now agree for most pools, but not all — so the rule stands:
**take the fee from the fill swap's own `Swap.fee`.**

### Price impact, measured from consecutive prints

| trade size | n | p25 | p50 | p75 |
| --- | --- | --- | --- | --- |
| <$10 | 197,304 | 1 | **4** | 22 | 
| $10-50 | 210,307 | 9 | **31** | 78 | 
| $50-150 | 159,068 | 39 | **108** | 216 | 
| $150-500 | 110,737 | 78 | **217** | 440 | 
| $500+ | 32,867 | 163 | **370** | 804 | 

### The hurdle at $100, median pool

```
entry impact      108 bps
exit impact       108 bps
fee in             30 bps
fee out            30 bps
gas                 2 bps
               ──────────
                  278 bps  ≈ 2.8%
```

SPEC Part II put this at **735 bps** on the 30%-synced cohort. It is now
**278 bps** — the fee floor fell from 163 to 30.0 bps per side
and impact from 204 to 108 bps. The business is materially better than
the spec assumed, and every hurdle constant in Appendix A needs replacing.

## 4. Right-censoring — the defect that invalidated the last holdout

The tape stops at the sync frontier. Forward data available per launch,
by creation decile:

| decile | n | median hours of forward tape | < 24h | < 1h |
| --- | --- | --- | --- | --- |
| 1 | 66 | 498.6 | 0 | 0 |
| 2 | 66 | 95.4 | 0 | 0 |
| 3 | 66 | 92.2 | 0 | 0 |
| 4 | 66 | 89.8 | 0 | 0 |
| 5 | 65 | 88.8 | 0 | 0 |
| 6 | 65 | 73.6 | 0 | 0 |
| 7 | 65 | 65.8 | 0 | 0 |
| 8 | 65 | 22.6 | 35 | 0 |
| 9 | 65 | 4.7 | 65 | 0 |
| 10 | 65 | 0.3 | 65 | 57 |

A 70/30 time split puts deciles 8–10 in the holdout — exactly the launches
with the least forward data. Exiting a truncated position at the last
available print and calling it a 24-hour return silently fills the holdout
with short-horizon returns. The harness now marks those positions **CENSORED**
and excludes them, reporting the count.

## 5. Auctions

| fact | value |
| --- | --- |
| auctions | 569 |
| with any bid | 272 |
| migrated to a traded pool | 111 |

## 6. Alternative venues

96,076 swaps across 409 same-token pools sit outside the canonical pool.
They are excluded from price (a 38-swap pool's price is noise) but their fee
tiers are a legitimate point-in-time execution feature — which is what SPEC A1
is about.
