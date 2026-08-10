#!/usr/bin/env node
// @ts-nocheck
/**
 * Tick-level liquidity events.
 *
 *   node tools/liquidity.ts backfill          # from the first pool's block
 *   node tools/liquidity.ts backfill --from N
 *   node tools/liquidity.ts status
 *
 * ---------------------------------------------------------------------------
 * Why this is a separate program and not an indexer handler
 *
 * `ModifyLiquidity` is already declared in `indexers/envio/config.yaml` and is
 * already delivered to a handler — the handler uses it to flip a pool live and
 * then throws the tick range away. Capturing it properly means adding a
 * `LiquidityEvent` entity to `schema.graphql`, and an entity addition forces
 * envio to drop and rebuild every table it owns. That would destroy a sync that
 * is most of the way through 30 million blocks in order to recover data we can
 * fetch independently in minutes.
 *
 * So this follows the construction `tools/funding.ts` already established: a
 * second reader against the same HyperSync source, writing into a table the
 * indexer does not own. Lowercase `liquidity_event`, deliberately NOT the
 * `LiquidityEvent` name envio would generate, because envio truncates its own
 * tables on reindex and assumes it is the sole writer.
 * ---------------------------------------------------------------------------
 *
 * What it unlocks, concretely: the fill simulator currently refuses any trade
 * that would leave the active tick range, because without a liquidity map it
 * cannot know what is on the other side. At $1,000 that is 362 of 381
 * otherwise-fillable launches reported as capacity limits, some of which are
 * genuinely fillable across ticks. It is also the only way to see an LP pull
 * liquidity, which the swap tape cannot show at all.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HYPERSYNC = process.env.HYPERSYNC_URL || "https://4663.hypersync.xyz";

/** The v4 singleton. Same address config.yaml pins for the PoolManager. */
const POOL_MANAGER = (process.env.POOL_MANAGER || "0x8366a39CC670B4001A1121B8F6A443A643e40951").toLowerCase();

/**
 * keccak256("ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)")
 *
 * Hardcoded rather than derived so this tool needs no crypto dependency — the
 * root package has none and adding one for a single constant is not worth it.
 * Re-derive with:
 *   node -e 'const {keccak256,toHex}=require("viem");
 *            console.log(keccak256(toHex("ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)")))'
 */
const TOPIC_MODIFY_LIQUIDITY = "0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec";

/** First block any launchpad pool existed. Nothing before it can be relevant. */
const DEFAULT_FROM = Number(process.env.LIQUIDITY_START_BLOCK || 8_780_488);
const PAGE_LIMIT = 20_000;

const PG_CONTAINER = process.env.ENVIO_PG_CONTAINER || "envio-postgres";
const PG_USER = process.env.ENVIO_PG_USER || "postgres";
const PG_DB = process.env.ENVIO_PG_DB || "envio-dev";
const DATABASE_URL = process.env.DATABASE_URL || "";

function readIndexerToken() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const env = readFileSync(join(here, "..", "indexers", "envio", ".env"), "utf8");
    return (env.match(/^ENVIO_API_TOKEN=(.*)$/m) || [])[1]?.trim() || "";
  } catch {
    return "";
  }
}

/** HyperSync answers 401 without this; the indexer already holds one. */
const HYPERSYNC_TOKEN = process.env.ENVIO_API_TOKEN || readIndexerToken();

/**
 * Same escape hatch analytics.ts uses: docker exec, or a real host.
 *
 * SQL goes over **stdin**, never `-c`. A batch insert of a few thousand rows is
 * hundreds of kilobytes, which exceeds the argv limit and fails with a truncated
 * error that looks like a SQL syntax problem rather than a size problem. It is
 * also the same reason extract.ts feeds psql with `-f -`.
 */
function psql(sql) {
  const [cmd, args] = DATABASE_URL
    ? ["psql", [DATABASE_URL]]
    : ["docker", ["exec", "-i", PG_CONTAINER, "psql", "-U", PG_USER, "-d", PG_DB]];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-f", "-"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`psql exited ${code}\n${err.trim().slice(0, 500)}`)),
    );
    child.stdin.end(sql);
  });
}

const DDL = `
CREATE TABLE IF NOT EXISTS liquidity_event (
  id                text PRIMARY KEY,
  pool_id           text NOT NULL,
  sender            text NOT NULL,
  "tickLower"       integer NOT NULL,
  "tickUpper"       integer NOT NULL,
  "liquidityDelta"  numeric NOT NULL,
  salt              text NOT NULL,
  "blockNumber"     bigint NOT NULL,
  "logIndex"        integer NOT NULL,
  "timestamp"       bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS liquidity_event_pool_idx  ON liquidity_event (pool_id);
CREATE INDEX IF NOT EXISTS liquidity_event_block_idx ON liquidity_event ("blockNumber");
-- The ordering every point-in-time read uses: a pool's events in event order.
CREATE INDEX IF NOT EXISTS liquidity_event_seq_idx   ON liquidity_event (pool_id, "blockNumber", "logIndex");

CREATE TABLE IF NOT EXISTS liquidity_cursor (
  id text PRIMARY KEY,
  "blockNumber" bigint NOT NULL
);
`;

// --- decoding ---------------------------------------------------------------

/**
 * Read a 32-byte ABI word as a signed two's-complement integer.
 *
 * Solidity sign-extends `int24` to a full word, so the same routine decodes
 * both the tick bounds and the `int256` delta. Reading them as unsigned would
 * turn every withdrawal into a number near 2^256 — which is precisely the
 * event we care most about.
 */
function readSignedWord(hex, wordIndex) {
  const start = 2 + wordIndex * 64;
  const raw = BigInt("0x" + hex.slice(start, start + 64));
  return raw >= 2n ** 255n ? raw - 2n ** 256n : raw;
}

/**
 * HyperSync returns indexed topics as flat `topic0`..`topic3` fields, not as a
 * `topics` array — reading the array shape yields undefined on every log and
 * silently decodes the entire crawl to nothing. The array form is accepted too
 * so this keeps working if the response shape is ever normalised.
 */
function topicsOf(log) {
  if (Array.isArray(log.topics)) return log.topics;
  return [log.topic0, log.topic1, log.topic2, log.topic3].filter((t) => t != null);
}

function decodeLog(log, blockTs) {
  const topics = topicsOf(log);
  if (topics.length < 3) return null;
  const data = log.data || "0x";
  if (data.length < 2 + 4 * 64) return null;

  const tickLower = Number(readSignedWord(data, 0));
  const tickUpper = Number(readSignedWord(data, 1));
  const liquidityDelta = readSignedWord(data, 2);
  const salt = "0x" + data.slice(2 + 3 * 64, 2 + 4 * 64);

  const block = Number(log.block_number);
  return {
    id: `${block}-${Number(log.log_index)}`,
    poolId: topics[1],
    // topic2 is an address left-padded into a word.
    sender: "0x" + topics[2].slice(-40),
    tickLower,
    tickUpper,
    liquidityDelta,
    salt,
    blockNumber: block,
    logIndex: Number(log.log_index),
    timestamp: blockTs.get(block) ?? 0,
  };
}

// --- crawl ------------------------------------------------------------------

async function query(fromBlock) {
  const body = {
    from_block: fromBlock,
    logs: [{ address: [POOL_MANAGER], topics: [[TOPIC_MODIFY_LIQUIDITY]] }],
    field_selection: {
      log: ["address", "topic0", "topic1", "topic2", "topic3", "data", "block_number", "log_index"],
      block: ["number", "timestamp"],
    },
    max_num_logs: PAGE_LIMIT,
  };

  // HyperSync rate-limits, and a backfill is many sequential pages, so a 429 is
  // an expected part of a normal run rather than a failure.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${HYPERSYNC}/query`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(HYPERSYNC_TOKEN ? { authorization: `Bearer ${HYPERSYNC_TOKEN}` } : {}),
      },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();

    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= 6) {
      throw new Error(`hypersync ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    const wait = Math.min(30_000, 1500 * 2 ** attempt);
    console.warn(`hypersync ${res.status} — retrying in ${wait / 1000}s`);
    await sleep(wait);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Deliberate pacing between pages.
 *
 * The indexer is usually syncing against the same API token, and a backfill
 * that sprints simply steals its quota — both then spend their time in
 * exponential backoff and the whole thing runs slower than if it had waited.
 */
const PAGE_PAUSE_MS = Number(process.env.LIQUIDITY_PAGE_PAUSE_MS || 250);

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

async function ingest(rows) {
  if (!rows.length) return 0;
  const values = rows.map(
    (r) =>
      `(${q(r.id)},${q(r.poolId)},${q(r.sender)},${r.tickLower},${r.tickUpper},` +
      `${r.liquidityDelta.toString()},${q(r.salt)},${r.blockNumber},${r.logIndex},${r.timestamp})`,
  );
  // Chunked: one statement with 20k tuples blows past argv limits through
  // `docker exec`.
  for (let i = 0; i < values.length; i += 2000) {
    await psql(
      `INSERT INTO liquidity_event
         (id,pool_id,sender,"tickLower","tickUpper","liquidityDelta",salt,"blockNumber","logIndex","timestamp")
       VALUES ${values.slice(i, i + 2000).join(",")}
       ON CONFLICT (id) DO NOTHING;`,
    );
  }
  return rows.length;
}

async function cmdBackfill(fromArg) {
  await psql(DDL);

  let from = fromArg;
  if (from === undefined) {
    const cur = (await psql(`SELECT "blockNumber" FROM liquidity_cursor WHERE id='modify_liquidity';`)).trim();
    from = cur ? Number(cur) + 1 : DEFAULT_FROM;
  }

  console.log(`crawling ModifyLiquidity from block ${from.toLocaleString()} …`);
  let total = 0;
  let pages = 0;
  const started = Date.now();

  for (;;) {
    const res = await query(from);
    const logs = res.data?.flatMap((b) => b.logs ?? []) ?? [];
    const blocks = res.data?.flatMap((b) => b.blocks ?? []) ?? [];
    const blockTs = new Map(blocks.map((b) => [Number(b.number), Number(b.timestamp)]));

    const decoded = logs.map((l) => decodeLog(l, blockTs)).filter(Boolean);
    total += await ingest(decoded);
    pages += 1;

    const next = res.next_block;
    if (!next || next <= from) break;
    from = next;

    await psql(
      `INSERT INTO liquidity_cursor (id,"blockNumber") VALUES ('modify_liquidity',${from - 1})
       ON CONFLICT (id) DO UPDATE SET "blockNumber" = EXCLUDED."blockNumber";`,
    );

    if (pages % 10 === 0) {
      const secs = ((Date.now() - started) / 1000).toFixed(0);
      console.log(`  block ${from.toLocaleString()} · ${total.toLocaleString()} events · ${secs}s`);
    }
    if (res.archive_height && from > res.archive_height) break;
    await sleep(PAGE_PAUSE_MS);
  }

  console.log(`done — ${total.toLocaleString()} liquidity events, up to block ${from.toLocaleString()}`);
  await cmdStatus();
}

async function cmdStatus() {
  const out = await psql(`
    SELECT
      (SELECT count(*) FROM liquidity_event),
      (SELECT count(DISTINCT pool_id) FROM liquidity_event),
      (SELECT count(*) FROM liquidity_event WHERE "liquidityDelta" < 0),
      (SELECT coalesce(max("blockNumber"),0) FROM liquidity_event),
      (SELECT coalesce("blockNumber",0) FROM liquidity_cursor WHERE id='modify_liquidity')
  `);
  const [n, pools, removals, maxBlock, cursor] = out.trim().split("|");
  console.log(
    `\nliquidity_event: ${Number(n).toLocaleString()} rows · ${Number(pools).toLocaleString()} pools · ` +
      `${Number(removals).toLocaleString()} withdrawals\n` +
      `max block ${Number(maxBlock).toLocaleString()} · cursor ${Number(cursor).toLocaleString()}\n`,
  );
}

// --- entry ------------------------------------------------------------------

const argv = process.argv.slice(2);
const cmd = argv[0] || "backfill";
const fromIdx = argv.indexOf("--from");
const fromArg = fromIdx !== -1 ? Number(argv[fromIdx + 1]) : undefined;

try {
  if (cmd === "backfill") await cmdBackfill(fromArg);
  else if (cmd === "status") await cmdStatus();
  else {
    console.error(`unknown command: ${cmd}\nuse: backfill | status`);
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`\n${err.message}\n`);
  process.exitCode = 1;
}
