#!/usr/bin/env node
/**
 * Data extraction for the research harness.
 *
 * Pulls the raw material the backtester needs out of the Envio Postgres and
 * turns it into per-launch chronological timelines. Nothing in here computes a
 * signal or an outcome — it only moves rows.
 *
 * Connection follows tools/analytics.mjs exactly: `docker exec` into the
 * Envio-managed container by default, or DATABASE_URL to talk to a real host.
 *
 * The canonical-pool rule is applied here, once, for the same reason
 * analytics.sql applies it: an impersonator token trading in an unblessed pool
 * carries a price that is not its price, and every downstream number inherits
 * the lie.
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

// --- queries ---------------------------------------------------------------

/**
 * The launch cohort.
 *
 * Deliberately NOT filtered to `hasTraded` or to survivors. A backtest that
 * only sees launches which went on to trade has already been told the answer.
 * Launches that died are the denominator, and dropping them is the single
 * easiest way to manufacture a strategy that looks profitable and is not.
 */
const LAUNCH_SQL = `
  SELECT
    l.id                                                   AS launch,
    l.path                                                 AS path,
    l.status                                               AS status,
    l.creator_id                                           AS creator,
    l."createdAtTimestamp"                                 AS created_at,
    l."tradeableAtTimestamp"                               AS tradeable_at,
    l."firstSwapAtTimestamp"                               AS first_swap_at,
    COALESCE(l."blocksToFirstSwap", -1)                    AS blocks_to_first_swap,
    l.auction_id                                           AS auction,
    l.pool_id                                              AS pool,
    t.symbol                                               AS symbol,
    COALESCE(t."totalSupply", '0')                         AS total_supply,
    COALESCE(p.fee, 0)                                     AS pool_fee
  FROM "Launch" l
  LEFT JOIN "Token" t ON t.id = l.token_id
  LEFT JOIN "Pool"  p ON p.id = l.pool_id
`;

/**
 * Swaps, canonical pools only, bounded to WINDOW_SECONDS past first swap.
 *
 * Ordered by (launch, timestamp, logIndex) so the consumer can walk each
 * launch's tape forward without ever sorting on a field that ties.
 */
const SWAP_SQL = `
  SELECT
    s.launch_id     AS launch,
    s."timestamp"   AS ts,
    s."blockNumber" AS block,
    s."logIndex"    AS log_index,
    s.origin        AS origin,
    s."isBuy"       AS is_buy,
    s."amountUSD"   AS usd,
    s."amountToken" AS tokens,
    s."priceUSD"    AS price
  FROM "Swap" s
  JOIN "Launch" l ON l.id = s.launch_id
  WHERE (l.pool_id IS NULL OR l.pool_id = s.pool_id)
    AND l."firstSwapAtTimestamp" IS NOT NULL
    AND s."timestamp" <= l."firstSwapAtTimestamp" + ${WINDOW_SECONDS}
  ORDER BY s.launch_id, s."timestamp", s."logIndex"
`;

/**
 * Auction bids, joined back to their launch.
 *
 * `quoteDelta` is the signed one: +shares on submit, -refund on exit, 0 on a
 * claim. Summing it gives live committed demand, which is the only auction
 * number that means anything before a pool exists.
 */
const BID_SQL = `
  SELECT
    l.id            AS launch,
    b."timestamp"   AS ts,
    b.bidder        AS bidder,
    b.kind          AS kind,
    b."quoteDelta"  AS quote_delta,
    b."amountETH"   AS eth,
    b."amountUSD"   AS usd
  FROM "Bid" b
  JOIN "Auction" a ON a.id = b.auction_id
  JOIN "Launch"  l ON l.auction_id = a.id
  ORDER BY l.id, b."timestamp", b."logIndex"
`;

// --- assembly --------------------------------------------------------------

/**
 * Build per-launch timelines.
 *
 * Returns a Map keyed by launch id. Each entry carries the launch row plus its
 * swap tape and bid tape, both already in chronological order. Everything
 * downstream reads prefixes of these arrays and never indexes past `now`.
 */
export async function loadTimelines({ verbose = true } = {}) {
  const log = (m) => verbose && process.stderr.write(`${m}\n`);

  log("· launches …");
  const launchRows = await copyOut(LAUNCH_SQL);
  log(`  ${launchRows.length} launches`);

  log("· swaps (canonical pools only) …");
  const swapRows = await copyOut(SWAP_SQL);
  log(`  ${swapRows.length} swaps`);

  log("· auction bids …");
  const bidRows = await copyOut(BID_SQL);
  log(`  ${bidRows.length} bids`);

  const timelines = new Map();
  for (const r of launchRows) {
    timelines.set(r.launch, {
      launch: r.launch,
      symbol: r.symbol || "",
      path: r.path,
      status: r.status,
      creator: r.creator,
      createdAt: num(r.created_at),
      tradeableAt: r.tradeable_at === "" ? null : num(r.tradeable_at),
      firstSwapAt: r.first_swap_at === "" ? null : num(r.first_swap_at),
      blocksToFirstSwap: num(r.blocks_to_first_swap),
      poolFee: num(r.pool_fee),
      hasAuction: r.auction !== "",
      swaps: [],
      bids: [],
    });
  }

  for (const r of swapRows) {
    const tl = timelines.get(r.launch);
    if (!tl) continue;
    tl.swaps.push({
      ts: num(r.ts),
      block: num(r.block),
      origin: r.origin,
      isBuy: r.is_buy === "t" || r.is_buy === "true",
      usd: num(r.usd),
      tokens: num(r.tokens),
      price: num(r.price),
    });
  }

  for (const r of bidRows) {
    const tl = timelines.get(r.launch);
    if (!tl) continue;
    tl.bids.push({
      ts: num(r.ts),
      bidder: r.bidder,
      kind: r.kind,
      quoteDelta: num(r.quote_delta),
      eth: num(r.eth),
      usd: num(r.usd),
    });
  }

  return timelines;
}

export { runSql, copyOut, parseCsv };
