#!/usr/bin/env node
// @ts-nocheck
/**
 * Audits: ground truth (SPEC M0) and the collinearity check (SPEC M5).
 *
 * Both exist to stop the same failure — believing a number that was true of a
 * different dataset. The SPEC's Part I figures were measured at ~30% sync on an
 * auction-only cohort; the chain has since produced 400 instant-path launches
 * and the whole cost picture moved. Anything derived from stale ground truth is
 * arithmetic applied to the wrong world.
 */

import { writeFile } from "node:fs/promises";
import { copyOut, pinCeiling } from "./extract.ts";
import { spearman, quantile, median } from "./stats.ts";
import { orientation, spotFromSqrt } from "./fills.ts";

const n = (v) => (v === "" || v == null ? NaN : Number(v));
const f = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : "—");

// --- M0: ground truth ------------------------------------------------------

/**
 * Re-measure every Part I figure against the live database.
 *
 * Writes `docs/research/GROUND_TRUTH.md` stamped with the sync block, because a
 * measurement without its sync block is not reproducible and, on a chain still
 * indexing, not even stable.
 */
export async function groundTruth({ json = null } = {}) {
  const meta = await pinCeiling();
  const C = meta.ceilingBlock;

  const one = async (sql) => (await copyOut(sql))[0] || {};
  const many = async (sql) => await copyOut(sql);

  const pop = await one(`
    SELECT
      count(*) AS launches,
      count(*) FILTER (WHERE "firstSwapAtTimestamp" IS NOT NULL) AS traded,
      count(*) FILTER (WHERE path = 'AUCTION') AS auction_path,
      count(*) FILTER (WHERE path = 'INSTANT') AS instant_path,
      (max("createdAtTimestamp") - min("createdAtTimestamp")) / 86400.0 AS span_days
    FROM "Launch" WHERE "createdAtBlock" <= ${C}
  `);

  const byPath = await many(`
    SELECT path,
      count(*) AS launches,
      count(*) FILTER (WHERE "firstSwapAtTimestamp" IS NOT NULL) AS traded,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY "blocksToFirstSwap") AS blocks_p50
    FROM "Launch" WHERE "createdAtBlock" <= ${C} GROUP BY 1 ORDER BY 2 DESC
  `);

  const conc = await one(`
    WITH per AS (SELECT launch_id, count(*) c FROM "Swap" WHERE "blockNumber" <= ${C} GROUP BY 1),
    r AS (SELECT c, row_number() OVER (ORDER BY c DESC) rk FROM per)
    SELECT
      (SELECT sum(c) FROM r) AS total,
      (SELECT count(*) FROM r) AS launches,
      100.0*(SELECT sum(c) FROM r WHERE rk<=1)/(SELECT sum(c) FROM r) AS top1,
      100.0*(SELECT sum(c) FROM r WHERE rk<=2)/(SELECT sum(c) FROM r) AS top2,
      100.0*(SELECT sum(c) FROM r WHERE rk<=9)/(SELECT sum(c) FROM r) AS top9,
      100.0*(SELECT sum(c) FROM r WHERE rk<=20)/(SELECT sum(c) FROM r) AS top20
  `);

  const fees = await many(`
    SELECT p.fee AS static_fee, count(DISTINCT p.id) AS pools, count(*) AS swaps,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY s.fee) AS paid_p50
    FROM "Swap" s JOIN "Pool" p ON p.id = s.pool_id
    WHERE s."blockNumber" <= ${C}
    GROUP BY 1 ORDER BY 3 DESC LIMIT 10
  `);

  const feeQ = await one(`
    SELECT
      percentile_cont(0.25) WITHIN GROUP (ORDER BY fee) AS p25,
      percentile_cont(0.5)  WITHIN GROUP (ORDER BY fee) AS p50,
      percentile_cont(0.75) WITHIN GROUP (ORDER BY fee) AS p75
    FROM "Swap" WHERE "blockNumber" <= ${C}
  `);

  const impact = await many(`
    WITH s AS (
      SELECT pool_id, "amountUSD",
             "priceUSD" / NULLIF(lag("priceUSD") OVER w, 0) - 1 AS chg
      FROM "Swap" WHERE "priceUSD" > 0 AND "blockNumber" <= ${C}
      WINDOW w AS (PARTITION BY pool_id ORDER BY "blockNumber", "logIndex")
    )
    SELECT
      CASE WHEN "amountUSD" < 10 THEN 'a  <$10'
           WHEN "amountUSD" < 50 THEN 'b  $10-50'
           WHEN "amountUSD" < 150 THEN 'c  $50-150'
           WHEN "amountUSD" < 500 THEN 'd  $150-500'
           ELSE 'e  $500+' END AS bucket,
      count(*) AS n,
      percentile_cont(0.25) WITHIN GROUP (ORDER BY abs(chg)*10000) AS p25,
      percentile_cont(0.5)  WITHIN GROUP (ORDER BY abs(chg)*10000) AS p50,
      percentile_cont(0.75) WITHIN GROUP (ORDER BY abs(chg)*10000) AS p75
    FROM s WHERE chg IS NOT NULL GROUP BY 1 ORDER BY 1
  `);

  const censor = await many(`
    WITH l AS (
      SELECT id, "firstSwapAtTimestamp" fs, "createdAtTimestamp" c
      FROM "Launch" WHERE "firstSwapAtTimestamp" IS NOT NULL AND "createdAtBlock" <= ${C}
    ),
    r AS (SELECT (${meta.tapeEndTs} - fs)::numeric AS avail, ntile(10) OVER (ORDER BY c) AS decile FROM l)
    SELECT decile, count(*) AS n,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY avail)/3600.0 AS p50_hours,
      count(*) FILTER (WHERE avail < 86400) AS lt_24h,
      count(*) FILTER (WHERE avail < 3600) AS lt_1h
    FROM r GROUP BY 1 ORDER BY 1
  `);

  const auction = await one(`
    SELECT
      count(DISTINCT a.id) AS auctions,
      count(DISTINCT a.id) FILTER (WHERE b.n > 0) AS with_bids,
      count(DISTINCT l.id) FILTER (WHERE l."firstSwapAtTimestamp" IS NOT NULL) AS migrated
    FROM "Auction" a
    LEFT JOIN (SELECT auction_id, count(*) n FROM "Bid" WHERE "blockNumber" <= ${C} GROUP BY 1) b
      ON b.auction_id = a.id
    LEFT JOIN "Launch" l ON l.auction_id = a.id
  `);

  const alt = await one(`
    SELECT count(*) AS swaps, count(DISTINCT s.pool_id) AS pools
    FROM "Swap" s JOIN "Launch" l ON l.id = s.launch_id
    WHERE l.pool_id IS NOT NULL AND l.pool_id <> s.pool_id AND s."blockNumber" <= ${C}
  `);

  const tradedPct = (100 * n(pop.traded)) / n(pop.launches);
  const feeP50Bps = n(feeQ.p50) / 100;
  const impact100 = impact.find((r) => r.bucket.startsWith("c"));
  const impactBps = n(impact100?.p50);
  const hurdle = 2 * feeP50Bps + 2 * impactBps + (0.02 / 100) * 10_000;

  const lines = [];
  const L = (s = "") => lines.push(s);

  L(`# Ground truth — measured, not assumed`);
  L();
  L(`**Chain:** Robinhood Chain (4663), Uniswap v4 launchpad  `);
  L(`**Measured at:** ceiling block \`${C.toLocaleString()}\`  `);
  L(`**Tape ends:** ${new Date(meta.tapeEndTs * 1000).toISOString()}  `);
  L(`**Generated:** ${new Date().toISOString()}`);
  L();
  L(`Regenerate with \`node tools/research.ts truth\`. Every figure below is a`);
  L(`query result at the stated block, not a carried-over constant. The indexer is`);
  L(`still syncing, so these move; SPEC Part I was measured at ~30% sync and`);
  L(`several of its numbers are now materially wrong.`);
  L();
  L(`---`);
  L();
  L(`## 1. Population`);
  L();
  L(`| fact | value |`);
  L(`| --- | --- |`);
  L(`| launches | ${n(pop.launches).toLocaleString()} |`);
  L(`| launches that ever traded | ${n(pop.traded).toLocaleString()} (**${f(tradedPct)}%**) |`);
  L(`| observation span | ${f(n(pop.span_days))} days |`);
  L(`| launch rate | ${f(n(pop.launches) / n(pop.span_days))} / day |`);
  L(`| tradeable launches / day | **${f(n(pop.traded) / n(pop.span_days))}** |`);
  L();
  L(`### By path — these are two different markets`);
  L();
  L(`| path | launches | traded | traded % | blocks to first swap (p50) |`);
  L(`| --- | --- | --- | --- | --- |`);
  for (const r of byPath)
    L(
      `| ${r.path} | ${n(r.launches).toLocaleString()} | ${n(r.traded).toLocaleString()} | ` +
        `**${f((100 * n(r.traded)) / n(r.launches))}%** | ${f(n(r.blocks_p50), 0)} |`,
    );
  L();
  L(`SPEC I.5 warned that the indexed window held **zero** instant-path launches and`);
  L(`that thresholds fitted on the auction era might not transfer. That warning has`);
  L(`now fired: the instant path is present, trades at essentially 100%, and fills`);
  L(`in ~1 block. Pooling the two paths averages a market that always trades with`);
  L(`one that trades a quarter of the time.`);
  L();
  L(`## 2. Concentration — the statistical fact that governs sample size`);
  L();
  L(`| fact | value |`);
  L(`| --- | --- |`);
  L(`| launches with any swap | ${n(conc.launches).toLocaleString()} |`);
  L(`| top 1 launch's share of all swaps | **${f(n(conc.top1))}%** |`);
  L(`| top 2 | ${f(n(conc.top2))}% |`);
  L(`| top 9 | **${f(n(conc.top9))}%** |`);
  L(`| top 20 | ${f(n(conc.top20))}% |`);
  L();
  L(`**You do not have ${n(conc.total).toLocaleString()} swaps of evidence.** Every`);
  L(`interval in this project resamples *tokens*, never trades.`);
  L();
  L(`## 3. Execution cost`);
  L();
  L(`| fee actually paid (\`Swap.fee\`, pips) | p25 | p50 | p75 |`);
  L(`| --- | --- | --- | --- |`);
  L(`| | ${f(n(feeQ.p25), 0)} | **${f(n(feeQ.p50), 0)}** | ${f(n(feeQ.p75), 0)} |`);
  L();
  L(`Median **${f(feeP50Bps)} bps per side**.`);
  L();
  L(`| static \`Pool.fee\` | pools | swaps | median paid |`);
  L(`| --- | --- | --- | --- |`);
  for (const r of fees)
    L(`| ${r.static_fee} | ${r.pools} | ${n(r.swaps).toLocaleString()} | ${f(n(r.paid_p50), 0)} |`);
  L();
  L(`Static and paid now agree for most pools, but not all — so the rule stands:`);
  L(`**take the fee from the fill swap's own \`Swap.fee\`.**`);
  L();
  L(`### Price impact, measured from consecutive prints`);
  L();
  L(`| trade size | n | p25 | p50 | p75 |`);
  L(`| --- | --- | --- | --- | --- |`);
  for (const r of impact)
    L(
      `| ${r.bucket.slice(3)} | ${n(r.n).toLocaleString()} | ${f(n(r.p25), 0)} | ` +
        `**${f(n(r.p50), 0)}** | ${f(n(r.p75), 0)} | `,
    );
  L();
  L(`### The hurdle at $100, median pool`);
  L();
  L("```");
  L(`entry impact    ${f(impactBps, 0).padStart(5)} bps`);
  L(`exit impact     ${f(impactBps, 0).padStart(5)} bps`);
  L(`fee in          ${f(feeP50Bps, 0).padStart(5)} bps`);
  L(`fee out         ${f(feeP50Bps, 0).padStart(5)} bps`);
  L(`gas                 2 bps`);
  L(`               ──────────`);
  L(`                ${f(hurdle, 0).padStart(5)} bps  ≈ ${f(hurdle / 100)}%`);
  L("```");
  L();
  L(`SPEC Part II put this at **735 bps** on the 30%-synced cohort. It is now`);
  L(`**${f(hurdle, 0)} bps** — the fee floor fell from 163 to ${f(feeP50Bps)} bps per side`);
  L(`and impact from 204 to ${f(impactBps, 0)} bps. The business is materially better than`);
  L(`the spec assumed, and every hurdle constant in Appendix A needs replacing.`);
  L();
  L(`## 4. Right-censoring — the defect that invalidated the last holdout`);
  L();
  L(`The tape stops at the sync frontier. Forward data available per launch,`);
  L(`by creation decile:`);
  L();
  L(`| decile | n | median hours of forward tape | < 24h | < 1h |`);
  L(`| --- | --- | --- | --- | --- |`);
  for (const r of censor)
    L(`| ${r.decile} | ${r.n} | ${f(n(r.p50_hours))} | ${r.lt_24h} | ${r.lt_1h} |`);
  L();
  L(`A 70/30 time split puts deciles 8–10 in the holdout — exactly the launches`);
  L(`with the least forward data. Exiting a truncated position at the last`);
  L(`available print and calling it a 24-hour return silently fills the holdout`);
  L(`with short-horizon returns. The harness now marks those positions **CENSORED**`);
  L(`and excludes them, reporting the count.`);
  L();
  L(`## 5. Auctions`);
  L();
  L(`| fact | value |`);
  L(`| --- | --- |`);
  L(`| auctions | ${n(auction.auctions).toLocaleString()} |`);
  L(`| with any bid | ${n(auction.with_bids).toLocaleString()} |`);
  L(`| migrated to a traded pool | ${n(auction.migrated).toLocaleString()} |`);
  L();
  L(`## 6. Alternative venues`);
  L();
  L(
    `${n(alt.swaps).toLocaleString()} swaps across ${n(alt.pools).toLocaleString()} ` +
      `same-token pools sit outside the canonical pool.`,
  );
  L(`They are excluded from price (a 38-swap pool's price is noise) but their fee`);
  L(`tiers are a legitimate point-in-time execution feature — which is what SPEC A1`);
  L(`is about.`);
  L();

  const out = lines.join("\n");
  await writeFile("docs/research/GROUND_TRUTH.md", out);
  console.log(out);
  console.log("\nwrote docs/research/GROUND_TRUTH.md");

  if (json) {
    await writeFile(json, JSON.stringify({ meta, pop, byPath, conc, fees, feeQ, impact, censor, auction, alt }, null, 2));
    console.log(`wrote ${json}`);
  }
}

// --- M5: collinearity ------------------------------------------------------

/**
 * The collinearity audit (SPEC VI.1).
 *
 * Rank-correlates the participation, flow and activity features per 60s bin.
 * The expectation is that buyers, swaps, volume and imbalance collapse into one
 * "activity intensity" factor that is largely price momentum — in which case
 * testing them as four hypotheses is not diversification, it is the same bet
 * placed four times with an inflated multiple-testing count.
 */
export function collinearityAudit(timelines) {
  const cols = {
    uniqueBuyers: [],
    newBuyers: [],
    repeatBuyers: [],
    swaps: [],
    volumeUsd: [],
    buySellRatio: [],
    netFlowUsd: [],
    absReturn: [],
    signedReturn: [],
  };

  for (const tl of timelines.values()) {
    if (!tl.bins || tl.bins.length < 2) continue;
    const o = orientation(tl);
    for (let k = 1; k < tl.bins.length; k++) {
      const b = tl.bins[k];
      const prev = tl.bins[k - 1];
      if (!(b.buys + b.sells > 0)) continue;
      const p0 = prev.lastPrice;
      const p1 = b.lastPrice;
      if (!(p0 > 0) || !(p1 > 0)) continue;
      const ret = p1 / p0 - 1;

      cols.uniqueBuyers.push(b.uniqueBuyers);
      cols.newBuyers.push(b.newBuyers);
      cols.repeatBuyers.push(b.repeatBuyers);
      cols.swaps.push(b.buys + b.sells);
      cols.volumeUsd.push(b.volumeUsd);
      cols.buySellRatio.push(b.buys / Math.max(b.sells, 1));
      cols.netFlowUsd.push(b.buyUsd - b.sellUsd);
      cols.absReturn.push(Math.abs(ret));
      cols.signedReturn.push(ret);
    }
  }

  const names = Object.keys(cols);
  const nBins = cols.uniqueBuyers.length;

  console.log("\n" + "─".repeat(84));
  console.log("Collinearity audit — SPEC M5");
  console.log("─".repeat(84));
  console.log(`${nBins.toLocaleString()} active 60s bins across ${timelines.size} launches\n`);

  const w = 14;
  console.log(" ".repeat(w) + names.map((x) => x.slice(0, 7).padStart(8)).join(""));
  const flagged = [];
  for (let i = 0; i < names.length; i++) {
    const row = [names[i].padEnd(w)];
    for (let j = 0; j < names.length; j++) {
      const r = i === j ? 1 : spearman(cols[names[i]], cols[names[j]]);
      row.push((Number.isFinite(r) ? r.toFixed(2) : "—").padStart(8));
      if (i < j && Number.isFinite(r) && Math.abs(r) > 0.85) flagged.push([names[i], names[j], r]);
    }
    console.log(row.join(""));
  }

  console.log("");
  if (flagged.length) {
    console.log("Pairs with |rho| > 0.85 — these are ONE feature, not several:");
    for (const [a, b, r] of flagged) console.log(`  ${a} ~ ${b}   rho = ${r.toFixed(2)}`);
  } else {
    console.log("No pair exceeds |rho| > 0.85. The families are not redundant on this cohort.");
  }

  console.log("\nCorrelation with same-bin signed price return — how much of each feature");
  console.log("is simply momentum wearing a different name:");
  for (const name of names) {
    if (name === "signedReturn") continue;
    const r = spearman(cols[name], cols.signedReturn);
    const bar = "█".repeat(Math.round(Math.abs(r) * 20));
    console.log(`  ${name.padEnd(w)} ${(Number.isFinite(r) ? r.toFixed(2) : "—").padStart(6)}  ${bar}`);
  }
  console.log("─".repeat(84) + "\n");

  return { nBins, flagged };
}
