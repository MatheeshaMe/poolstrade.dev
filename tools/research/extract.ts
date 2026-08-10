#!/usr/bin/env node
// @ts-nocheck
/**
 * Data extraction for the research harness.
 *
 * Pulls the raw material the backtester needs out of the Envio Postgres and
 * turns it into per-launch chronological timelines. Nothing in here computes a
 * signal or an outcome — it only moves rows.
 *
 * Connection follows tools/analytics.ts exactly: `docker exec` into the
 * Envio-managed container by default, or DATABASE_URL to talk to a real host.
 *
 * Three properties of this file are load-bearing:
 *
 *   1. **A pinned block ceiling.** The indexer is syncing while research runs.
 *      Two extracts minutes apart otherwise see different tapes, which makes
 *      results irreproducible and the "immutable trigger table" of SPEC III.1
 *      impossible. Every query is bounded by one ceiling chosen at run start.
 *   2. **Explicit censoring metadata.** The tape stops at the sync frontier, so
 *      launches near the frontier have no forward data. That is not the same as
 *      "the token went nowhere", and conflating the two is how the previous
 *      harness produced a holdout of near-zero returns.
 *   3. **Pool state on every swap.** `sqrtPriceX96`, `liquidity`, `tick` and
 *      `fee` are what make a real fill simulator possible. They exist in the
 *      schema and the previous version of this file did not select them.
 *
 * The canonical-pool rule is applied here, once, for price purposes: an
 * alternative-fee-tier pool with 38 lifetime swaps carries a price that is not
 * the token's price. Alt tiers are still summarised (see `altPools`) because
 * SPEC A1 makes execution cost the first filter and the cheapest venue is part
 * of that.
 */

import { spawn } from "node:child_process";

const PG_CONTAINER = process.env.ENVIO_PG_CONTAINER || "envio-postgres";
const PG_USER = process.env.ENVIO_PG_USER || "postgres";
const PG_DB = process.env.ENVIO_PG_DB || "envio-dev";
const DATABASE_URL = process.env.DATABASE_URL || "";

/** Hard cap on how far past first swap we pull. Max horizon is 24h; 48h is slack. */
const WINDOW_SECONDS = Number(process.env.RESEARCH_WINDOW_SECONDS || 172_800);

// --- plumbing --------------------------------------------------------------

function psqlArgs(sqlText) {
  const base = DATABASE_URL
    ? ["psql", DATABASE_URL]
    : ["docker", "exec", "-i", PG_CONTAINER, "psql", "-U", PG_USER, "-d", PG_DB];
  return { cmd: base[0], args: [...base.slice(1), "-v", "ON_ERROR_STOP=1", "-f", "-"], sqlText };
}

/**
 * Run SQL and stream stdout back as a string.
 *
 * Big scripts go over stdin, never argv — a COPY body with a token name in it
 * is attacker-controlled text and has no business on a command line.
 */
function runSql(sqlText) {
  const { cmd, args } = psqlArgs(sqlText);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`psql exited ${code}\n${err.trim() || "(no stderr)"}`));
        return;
      }
      resolve(out);
    });
    child.stdin.end(sqlText);
  });
}

/**
 * Minimal CSV reader. Postgres COPY ... WITH CSV quotes any field containing a
 * comma, quote or newline and doubles embedded quotes; that is the whole
 * grammar, so this handles all of it.
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      row.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\r") {
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Streaming COPY: parse rows as they arrive and hand each to `onRow`.
 *
 * The buffering version below holds three copies of the result at once — the
 * full CSV text, the parsed array-of-arrays, and the array of objects. At three
 * million swaps that is several gigabytes and the process dies before it can
 * compute anything. This one keeps only the current partial field.
 *
 * The parser is the same grammar as `parseCsv`, driven incrementally, because
 * a quoted field may legitimately contain a newline — token names are
 * attacker-controlled text and some of them do.
 */
function copyOutEach(query, onRow) {
  const sqlText = `COPY (${query}) TO STDOUT WITH CSV HEADER;`;
  const { cmd, args } = psqlArgs(sqlText);

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    let header = null;
    let row = [];
    let field = "";
    let quoted = false;
    let pendingQuote = false;
    let count = 0;

    const endField = () => {
      row.push(field);
      field = "";
    };
    const endRow = () => {
      endField();
      if (header === null) {
        header = row;
      } else if (row.length === header.length) {
        const obj = {};
        for (let c = 0; c < header.length; c++) obj[header[c]] = row[c];
        onRow(obj);
        count += 1;
      }
      row = [];
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        if (pendingQuote) {
          // Previous chunk ended on a quote inside a quoted field; this decides
          // whether it was an escaped quote or the end of the field.
          pendingQuote = false;
          if (ch === '"') {
            field += '"';
            continue;
          }
          quoted = false;
        }
        if (quoted) {
          if (ch === '"') {
            if (i + 1 < chunk.length) {
              if (chunk[i + 1] === '"') {
                field += '"';
                i += 1;
              } else quoted = false;
            } else pendingQuote = true;
            continue;
          }
          field += ch;
          continue;
        }
        if (ch === '"') quoted = true;
        else if (ch === ",") endField();
        else if (ch === "\n") endRow();
        else if (ch !== "\r") field += ch;
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (field.length > 0 || row.length > 0) endRow();
      if (code !== 0) {
        reject(new Error(`psql exited ${code}\n${err.trim() || "(no stderr)"}`));
        return;
      }
      resolve(count);
    });
    child.stdin.end(sqlText);
  });
}

/** COPY a query out as CSV and return array-of-objects keyed by the header row. */
async function copyOut(query) {
  const text = await runSql(`COPY (${query}) TO STDOUT WITH CSV HEADER;`);
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  const header = rows[0];
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    if (rows[r].length !== header.length) continue;
    const obj = {};
    for (let c = 0; c < header.length; c++) obj[header[c]] = rows[r][c];
    out.push(obj);
  }
  return out;
}

const num = (v) => (v === "" || v === null || v === undefined ? 0 : Number(v));
const big = (v) => {
  if (v === "" || v === null || v === undefined) return 0n;
  // Numerics come back as decimal strings; these particular columns are
  // integral, but a trailing ".0" from Postgres would break BigInt().
  const dot = v.indexOf(".");
  try {
    return BigInt(dot === -1 ? v : v.slice(0, dot));
  } catch {
    return 0n;
  }
};

// --- the pinned ceiling ----------------------------------------------------

/**
 * Choose the block ceiling for this run.
 *
 * Everything downstream is filtered to `blockNumber <= ceiling`, and
 * `tapeEndTs` is that block's timestamp. A position whose horizon runs past
 * `tapeEndTs` is right-censored: we do not know what happened, and the honest
 * thing is to say so rather than to exit it at the last print and call that a
 * 24-hour return.
 */
export async function pinCeiling() {
  const forced = process.env.RESEARCH_MAX_BLOCK;
  const rows = await copyOut(`
    SELECT max("blockNumber") AS b FROM "Swap"
  `);
  const headBlock = num(rows[0]?.b);
  const ceiling = forced ? Number(forced) : headBlock;

  const tsRows = await copyOut(`
    SELECT max("timestamp") AS t FROM "Swap" WHERE "blockNumber" <= ${ceiling}
  `);

  /**
   * How far the out-of-band liquidity crawl has actually reached.
   *
   * This is load-bearing and easy to get catastrophically wrong. The crawl runs
   * independently of the indexer and lags it, so a launch beyond the frontier
   * has **no liquidity events because nobody looked**, not because its LP sat
   * still. Any rule that reads "no withdrawal" as a positive signal would fire
   * on every uncrawled launch and report a spectacular edge that is purely an
   * artifact of crawl progress.
   *
   * So the frontier is pinned here and every liquidity-derived feature is gated
   * on it. Zero means the crawl has not run at all.
   */
  let liquidityCoveredToBlock = 0;
  try {
    const covRows = await copyOut(`
      SELECT "blockNumber" AS b FROM liquidity_cursor WHERE id = 'modify_liquidity'
    `);
    liquidityCoveredToBlock = num(covRows[0]?.b);
  } catch {
    liquidityCoveredToBlock = 0;
  }

  return {
    ceilingBlock: ceiling,
    headBlock,
    tapeEndTs: num(tsRows[0]?.t),
    liquidityCoveredToBlock,
  };
}

// --- queries ---------------------------------------------------------------

/**
 * The launch cohort.
 *
 * Deliberately NOT filtered to `hasTraded` or to survivors. A backtest that
 * only sees launches which went on to trade has already been told the answer.
 * Launches that died are the denominator, and dropping them is the single
 * easiest way to manufacture a strategy that looks profitable and is not.
 *
 * `alt_pool_min_fee` is the cheapest same-token venue that existed by the
 * ceiling. It is a legitimate point-in-time feature only if compared against
 * pool creation time, so the creation block comes with it.
 */
const launchSql = (ceiling) => `
  SELECT
    l.id                                                   AS launch,
    l.path                                                 AS path,
    l.status                                               AS status,
    l.creator_id                                           AS creator,
    l.token_id                                             AS token,
    l."createdAtTimestamp"                                 AS created_at,
    l."tradeableAtTimestamp"                               AS tradeable_at,
    l."firstSwapAtTimestamp"                               AS first_swap_at,
    COALESCE(l."blocksToFirstSwap", -1)                    AS blocks_to_first_swap,
    l.auction_id                                           AS auction,
    l.pool_id                                              AS pool,
    t.symbol                                               AS symbol,
    COALESCE(t.decimals, 18)                               AS decimals,
    COALESCE(t."totalSupply", '0')                         AS total_supply,
    COALESCE(p.fee, 0)                                     AS pool_fee,
    COALESCE(p."tickSpacing", 0)                           AS tick_spacing,
    COALESCE(p.hooks, '')                                  AS hooks,
    COALESCE(p."tokenIsCurrency", 1)                       AS token_is_currency,
    COALESCE(p."isNativeQuote", true)                       AS is_native_quote,
    COALESCE(p."initialLiquidityUSD", 0)                   AS initial_liquidity_usd,
    COALESCE(p."createdAtTimestamp", 0)                    AS pool_created_at
  FROM "Launch" l
  LEFT JOIN "Token" t ON t.id = l.token_id
  LEFT JOIN "Pool"  p ON p.id = l.pool_id
  WHERE l."createdAtBlock" <= ${ceiling}
`;

/**
 * Swaps, canonical pools only, bounded to WINDOW_SECONDS past first swap.
 *
 * Ordered by (launch, block, logIndex) — the only true event order on a chain
 * where 1.93 blocks share each one-second timestamp. Ordering by timestamp
 * first, as this query previously did, silently reorders same-second events.
 *
 * The four pool-state columns are the point of this query. Without them there
 * is no fill simulator, and without a fill simulator no cost number downstream
 * means anything.
 */
const swapSql = (ceiling) => `
  SELECT
    s.launch_id      AS launch,
    s."timestamp"    AS ts,
    s."blockNumber"  AS block,
    s."logIndex"     AS log_index,
    s.origin         AS origin,
    s."isBuy"        AS is_buy,
    s."amountUSD"    AS usd,
    s."amountToken"  AS tokens,
    s."amountQuote"  AS quote,
    s."priceUSD"     AS price,
    s."sqrtPriceX96" AS sqrt_price,
    s.tick           AS tick,
    s.liquidity      AS liquidity,
    s.fee            AS fee
  FROM "Swap" s
  JOIN "Launch" l ON l.id = s.launch_id
  WHERE l.pool_id = s.pool_id
    AND s."blockNumber" <= ${ceiling}
    AND l."firstSwapAtTimestamp" IS NOT NULL
    AND s."timestamp" <= l."firstSwapAtTimestamp" + ${WINDOW_SECONDS}
  ORDER BY s.launch_id, s."blockNumber", s."logIndex"
`;

/**
 * Auction bids, joined back to their launch.
 *
 * `quoteDelta` is the signed one: +shares on submit, -refund on exit, 0 on a
 * claim. Summing it gives live committed demand, which is the only auction
 * number that means anything before a pool exists. `Auction` aggregate columns
 * are at-head values and are therefore look-ahead; they are never read.
 */
const bidSql = (ceiling) => `
  SELECT
    l.id            AS launch,
    b."timestamp"   AS ts,
    b."blockNumber" AS block,
    b.bidder        AS bidder,
    b.kind          AS kind,
    b."quoteDelta"  AS quote_delta,
    b."amountETH"   AS eth,
    b."amountUSD"   AS usd
  FROM "Bid" b
  JOIN "Auction" a ON a.id = b.auction_id
  JOIN "Launch"  l ON l.auction_id = a.id
  WHERE b."blockNumber" <= ${ceiling}
  ORDER BY l.id, b."blockNumber", b."logIndex"
`;

/**
 * Pre-trade token transfers — the funding graph, and the input to SPEC A3.
 *
 * Only `preTrade` rows are pulled: these are allocations that existed before
 * any price did, which is what makes the feature genuinely pre-price rather
 * than a restatement of who bought early. Pool-counterparty rows are excluded
 * because a transfer into the pool is liquidity provision, not an allocation.
 */
const transferSql = (ceiling) => `
  SELECT
    l.id                 AS launch,
    tt."to"              AS recipient,
    tt."supplyShare"     AS supply_share,
    tt."fromCreator"     AS from_creator,
    tt."timestamp"       AS ts
  FROM "TokenTransfer" tt
  JOIN "Launch" l ON l.token_id = tt.token_id
  WHERE tt."preTrade" = true
    AND tt."counterpartyIsPool" = false
    AND tt."blockNumber" <= ${ceiling}
  ORDER BY l.id, tt."blockNumber", tt."logIndex"
`;

/**
 * Same-token pools other than the canonical one.
 *
 * Not used for price. Used for SPEC A1: the cheapest fee tier available at
 * trigger time is a point-in-time execution feature, and on this chain fee
 * tiers span 1 pip to 320,000 pips, so venue choice dominates most signals.
 */
const altPoolSql = (ceiling) => `
  SELECT
    l.id                     AS launch,
    p.id                     AS pool,
    p.fee                    AS fee,
    p."createdAtTimestamp"   AS created_at,
    COALESCE(sw.n, 0)        AS swaps
  FROM "Pool" p
  JOIN "Launch" l ON l.token_id = p.token_id
  LEFT JOIN (
    SELECT pool_id, count(*) AS n FROM "Swap"
    WHERE "blockNumber" <= ${ceiling} GROUP BY 1
  ) sw ON sw.pool_id = p.id
  WHERE p."createdAtBlock" <= ${ceiling}
    AND (l.pool_id IS NULL OR p.id <> l.pool_id)
`;

/**
 * Tick-level liquidity events for the canonical pool.
 *
 * Read from `liquidity_event`, the lowercase table `tools/liquidity.ts`
 * maintains — NOT an envio-owned entity. If the crawl has not been run the
 * table will not exist, which is handled by the caller rather than being fatal:
 * everything else in the harness works without it, and only cross-tick fills
 * and B5 degrade.
 */
const liquiditySql = (ceiling) => `
  SELECT
    l.id                 AS launch,
    le."tickLower"       AS tick_lower,
    le."tickUpper"       AS tick_upper,
    le."liquidityDelta"  AS liquidity_delta,
    le.sender            AS sender,
    le."blockNumber"     AS block,
    le."logIndex"        AS log_index,
    le."timestamp"       AS ts
  FROM liquidity_event le
  JOIN "Launch" l ON l.pool_id = le.pool_id
  WHERE le."blockNumber" <= ${ceiling}
  ORDER BY l.id, le."blockNumber", le."logIndex"
`;

// --- assembly --------------------------------------------------------------

/**
 * Build per-launch timelines.
 *
 * Returns `{ timelines, meta }`. Each timeline carries the launch row plus its
 * swap tape, bid tape, pre-trade allocation list and alt-venue list, all in
 * chronological order. Everything downstream reads prefixes of these arrays and
 * never indexes past `now`.
 */
export async function loadTimelines({ verbose = true } = {}) {
  const log = (m) => verbose && process.stderr.write(`${m}\n`);

  const meta = await pinCeiling();
  log(
    `· ceiling block ${meta.ceilingBlock.toLocaleString()} (head ${meta.headBlock.toLocaleString()}), ` +
      `tape ends ${new Date(meta.tapeEndTs * 1000).toISOString()}`
  );

  log("· launches …");
  const launchRows = await copyOut(launchSql(meta.ceilingBlock));
  log(`  ${launchRows.length} launches`);

  log("· swaps (canonical pools only, with pool state) …");
  // Streamed, not buffered: at three million rows the buffering path holds the
  // CSV text, the parsed rows and the objects simultaneously and runs the
  // process out of memory before any research happens.
  let swapCount = 0;

  log("· auction bids …");
  const bidRows = await copyOut(bidSql(meta.ceilingBlock));
  log(`  ${bidRows.length} bids`);

  log("· pre-trade allocations …");
  const transferRows = await copyOut(transferSql(meta.ceilingBlock));
  log(`  ${transferRows.length} pre-trade transfers`);

  log("· alternative venues …");
  const altRows = await copyOut(altPoolSql(meta.ceilingBlock));
  log(`  ${altRows.length} alt pools`);

  /**
   * Liquidity events are optional. `tools/liquidity.ts backfill` populates
   * them out of band and may not have been run, or may still be running — in
   * which case the harness still works, it just cannot cross ticks or see an LP
   * pull its range.
   */
  let liquidityRows = [];
  try {
    log("· tick liquidity events …");
    liquidityRows = await copyOut(liquiditySql(meta.ceilingBlock));
    log(`  ${liquidityRows.length} liquidity events`);
  } catch {
    log("  (none — run `node tools/liquidity.ts backfill` to enable cross-tick fills and B5)");
  }

  const timelines = new Map();
  for (const r of launchRows) {
    timelines.set(r.launch, {
      launch: r.launch,
      token: r.token,
      symbol: r.symbol || "",
      path: r.path,
      status: r.status,
      creator: r.creator,
      createdAt: num(r.created_at),
      tradeableAt: r.tradeable_at === "" ? null : num(r.tradeable_at),
      firstSwapAt: r.first_swap_at === "" ? null : num(r.first_swap_at),
      blocksToFirstSwap: num(r.blocks_to_first_swap),
      decimals: num(r.decimals) || 18,
      /** Static initialize fee. Present for reference; NEVER used as a cost. */
      poolFeeStatic: num(r.pool_fee),
      tickSpacing: num(r.tick_spacing),
      hooks: r.hooks || "",
      /** 0 → token is currency0; 1 → token is currency1 (quote is currency0). */
      tokenIsCurrency: num(r.token_is_currency),
      isNativeQuote: r.is_native_quote === "t" || r.is_native_quote === "true",
      initialLiquidityUsd: num(r.initial_liquidity_usd),
      poolCreatedAt: num(r.pool_created_at),
      hasAuction: r.auction !== "",
      /** Set from the pinned ceiling; a horizon past this is censored, not flat. */
      tapeEndTs: meta.tapeEndTs,
      swaps: [],
      bids: [],
      preTrade: [],
      altPools: [],
      /** ModifyLiquidity stream, in event order. Empty if the crawl has not run. */
      liquidityEvents: [],
      /**
       * Whether the liquidity crawl has passed this launch's whole tape.
       *
       * False means "we do not know what the LPs did", which is NOT the same as
       * "the LPs did nothing" — see the note on `liquidityCoveredToBlock`.
       */
      liquidityCovered: false,
    });
  }

  swapCount = await copyOutEach(swapSql(meta.ceilingBlock), (r) => {
    const tl = timelines.get(r.launch);
    if (!tl) return;
    tl.swaps.push({
      ts: num(r.ts),
      block: num(r.block),
      logIndex: num(r.log_index),
      origin: r.origin,
      isBuy: r.is_buy === "t" || r.is_buy === "true",
      usd: num(r.usd),
      tokens: num(r.tokens),
      quote: num(r.quote),
      price: num(r.price),
      /** Pool state AFTER this swap — that is what the v4 Swap event reports. */
      sqrtPriceX96: big(r.sqrt_price),
      tick: num(r.tick),
      liquidity: big(r.liquidity),
      /** Fee actually paid, in pips (1e-6). The static Pool.fee is not this. */
      feePips: num(r.fee),
    });
  });
  log(`  ${swapCount} swaps`);

  for (const r of bidRows) {
    const tl = timelines.get(r.launch);
    if (!tl) continue;
    tl.bids.push({
      ts: num(r.ts),
      block: num(r.block),
      bidder: r.bidder,
      kind: r.kind,
      quoteDelta: num(r.quote_delta),
      eth: num(r.eth),
      usd: num(r.usd),
    });
  }

  for (const r of transferRows) {
    const tl = timelines.get(r.launch);
    if (!tl) continue;
    tl.preTrade.push({
      recipient: r.recipient,
      supplyShare: num(r.supply_share),
      fromCreator: r.from_creator === "t" || r.from_creator === "true",
      ts: num(r.ts),
    });
  }

  for (const r of altRows) {
    const tl = timelines.get(r.launch);
    if (!tl) continue;
    tl.altPools.push({
      pool: r.pool,
      feePips: num(r.fee),
      createdAt: num(r.created_at),
      swaps: num(r.swaps),
    });
  }

  for (const r of liquidityRows) {
    const tl = timelines.get(r.launch);
    if (!tl) continue;
    tl.liquidityEvents.push({
      tickLower: num(r.tick_lower),
      tickUpper: num(r.tick_upper),
      // Signed, and frequently negative — a withdrawal is the interesting case.
      liquidityDelta: big(r.liquidity_delta),
      sender: r.sender,
      blockNumber: num(r.block),
      logIndex: num(r.log_index),
      timestamp: num(r.ts),
    });
  }

  /**
   * Mark which launches the crawl actually covers.
   *
   * A launch counts as covered only if the crawl frontier is past the LAST swap
   * in its window — the withdrawal we most want to detect is the one that
   * happens late, so partial coverage of a launch is no coverage at all.
   */
  let covered = 0;
  for (const tl of timelines.values()) {
    if (!meta.liquidityCoveredToBlock || tl.swaps.length === 0) continue;
    const lastBlock = tl.swaps[tl.swaps.length - 1].block;
    if (lastBlock <= meta.liquidityCoveredToBlock) {
      tl.liquidityCovered = true;
      covered += 1;
    }
  }
  if (meta.liquidityCoveredToBlock) {
    log(
      `  liquidity crawl covers block ${meta.liquidityCoveredToBlock.toLocaleString()} ` +
        `→ ${covered} of ${timelines.size} launches fully covered`,
    );
  }

  return { timelines, meta };
}

export { runSql, copyOut, parseCsv, num, big };
