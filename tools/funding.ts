#!/usr/bin/env node
// @ts-nocheck
/**
 * Native-ETH funding edges.
 *
 *   node tools/funding.ts backfill          # from the indexer's start block
 *   node tools/funding.ts backfill --from N
 *   node tools/funding.ts follow            # keep pace with the head
 *
 * ---------------------------------------------------------------------------
 * Why this is a separate program and not an indexer handler
 *
 * A plain ETH send emits no log. There is no `Transfer` event, no topic, no
 * receipt entry — the value movement exists only as a field on the transaction
 * itself. Envio HyperIndex is an event-driven framework: handlers are keyed to
 * log signatures, so no handler can ever fire for `alice -> bob, 0.4 ETH`.
 * This is a property of the data, not a gap in the config, and no amount of
 * wildcard matching fixes it.
 *
 * HyperSync does expose transactions directly, which is where the indexer's own
 * `field_selection.transaction_fields` gets `from` and `value` from. So the
 * correct construction is a second reader against the same source, writing into
 * the same Postgres the indexer owns. That is this file.
 *
 * It writes to `native_transfer`, deliberately NOT to the `NativeTransfer`
 * table envio generates from schema.graphql: envio truncates and rebuilds its
 * own tables on reindex, and reorg-handling assumes it is the sole writer.
 * Sharing a table with the indexer would mean this crawler's rows vanish on the
 * next `envio dev -r`. The schema entity stays as the documented shape; this
 * table is the one that survives.
 * ---------------------------------------------------------------------------
 *
 * Alpha, concretely: the edge worth having is not "someone sent ETH", it is
 * "an address with no history received gas and immediately went and sniped a
 * launch". `fundsFreshWallet` marks exactly that, and it is why the crawler
 * tracks first-seen block per address as it goes.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HYPERSYNC = process.env.HYPERSYNC_URL || "https://4663.hypersync.xyz";

function readIndexerToken() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const env = readFileSync(join(here, "..", "indexers", "envio", ".env"), "utf8");
    return (env.match(/^ENVIO_API_TOKEN=(.*)$/m) || [])[1]?.trim() || "";
  } catch {
    return "";
  }
}

/**
 * HyperSync answers 401 without this. The indexer already holds one in
 * indexers/envio/.env, so read that rather than inventing a second secret.
 */
const HYPERSYNC_TOKEN = process.env.ENVIO_API_TOKEN || readIndexerToken();
/** Matches config.yaml start_block — the launcher's first TokenCreated. */
const DEFAULT_FROM = Number(process.env.FUNDING_START_BLOCK || 4727385);
/** HyperSync caps a response by size, not count; this is just a safety valve. */
const PAGE_LIMIT = 20_000;

const PG_CONTAINER = process.env.ENVIO_PG_CONTAINER || "envio-postgres";
const PG_USER = process.env.ENVIO_PG_USER || "postgres";
const PG_DB = process.env.ENVIO_PG_DB || "envio-dev";
const DATABASE_URL = process.env.DATABASE_URL || "";

/**
 * Same escape hatch analytics.ts uses: docker exec, or a real host.
 *
 * SQL goes over **stdin**, never `-c`. A batch insert of a few thousand funding
 * edges is hundreds of kilobytes, which exceeds the argv limit and fails with a
 * truncated error that reads like a SQL problem rather than a size problem.
 */
function psql(sql) {
  const [cmd, base] = DATABASE_URL
    ? ["psql", [DATABASE_URL]]
    : ["docker", ["exec", "-i", PG_CONTAINER, "psql", "-U", PG_USER, "-d", PG_DB]];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...base, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-f", "-"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (c) =>
      c === 0 ? resolve(out) : reject(new Error(`psql exited ${c}\n${err.trim().slice(0, 500)}`)),
    );
    child.stdin.end(sql);
  });
}

const DDL = `
CREATE TABLE IF NOT EXISTS native_transfer (
  id                text PRIMARY KEY,
  "from"            text NOT NULL,
  "to"              text NOT NULL,
  value             numeric NOT NULL,
  "amountETH"       numeric NOT NULL,
  "blockNumber"     bigint NOT NULL,
  "timestamp"       bigint NOT NULL,
  "fundsFreshWallet" boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS native_transfer_from_idx  ON native_transfer ("from");
CREATE INDEX IF NOT EXISTS native_transfer_to_idx    ON native_transfer ("to");
CREATE INDEX IF NOT EXISTS native_transfer_fresh_idx ON native_transfer ("fundsFreshWallet");
CREATE INDEX IF NOT EXISTS native_transfer_block_idx ON native_transfer ("blockNumber");

-- First block an address was ever seen SENDING from. An address funded before
-- this block was funded while it was still empty, which is the signal.
CREATE TABLE IF NOT EXISTS address_first_seen (
  address text PRIMARY KEY,
  "firstSentBlock" bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS funding_cursor (
  id text PRIMARY KEY,
  "blockNumber" bigint NOT NULL
);
`;

/**
 * Largest number of addresses to put in a single request.
 *
 * Each appears twice (once under `to`, once under `from`) at ~45 bytes, so
 * 4,000 addresses is roughly 360 KB — comfortably inside the 2 MB limit with
 * room for the rest of the body.
 */
const MAX_ADDRS_PER_REQUEST = Number(process.env.FUNDING_MAX_ADDRS || 4000);

/**
 * Issue one request per address group and merge.
 *
 * The previous version chunked the address list and then put **every chunk into
 * the same body**, so chunking reduced nothing and the request grew with the
 * wallet set until it exceeded the limit. Splitting has to happen at the
 * request boundary, not inside it.
 *
 * `next_block` is merged with `min` across groups: each group may scan a
 * different distance, and advancing to the furthest would skip blocks for the
 * groups that lagged. Re-reading a range is harmless — the insert is
 * idempotent — whereas skipping one loses funding edges silently.
 */
async function query(fromBlock, addressChunks) {
  const flat = addressChunks.flat();
  const groups = [];
  for (let i = 0; i < flat.length; i += MAX_ADDRS_PER_REQUEST)
    groups.push(flat.slice(i, i + MAX_ADDRS_PER_REQUEST));

  const merged = { data: [], archive_height: 0 };
  const advances = [];
  for (const g of groups) {
    const res = await queryOne(fromBlock, [g]);
    if (res.data) merged.data.push(...res.data);
    const nb = Number(res.next_block ?? fromBlock);
    if (nb > fromBlock) advances.push(nb);
    merged.archive_height = Math.max(merged.archive_height, Number(res.archive_height || 0));
  }
  /**
   * Advance to the SMALLEST forward step any group made, so no group is skipped
   * past blocks it has not scanned. Groups that reported no advance at all are
   * excluded rather than pinning the cursor — including them makes `min` equal
   * to `fromBlock`, the caller reads that as "caught up", and the crawl stops
   * after a single page.
   */
  merged.next_block = advances.length ? Math.min(...advances) : fromBlock;
  return merged;
}

async function queryOne(fromBlock, addressChunks) {
  // Scoped, not chain-wide. Unfiltered, the first 4,400 blocks alone carry
  // 9,233 value transfers — across 24.5M blocks that is tens of millions of
  // rows, essentially all of it about addresses that never touch a launch.
  //
  // Asking HyperSync for `to IN (our wallets)` moves the filter server-side and
  // makes the crawl proportional to the dataset we serve. The `from` side needs
  // no filter: whoever funded one of our wallets is by definition the edge we
  // came for.
  // Both directions. `to` gives the funding edge we came for; `from` is what
  // makes `fundsFreshWallet` computable at all — without seeing a wallet's own
  // outbound transactions there is no first-sent block to compare against.
  // HyperSync ORs the filter objects together.
  const body = {
    from_block: fromBlock,
    transactions: [
      ...addressChunks.map((chunk) => ({ to: chunk })),
      ...addressChunks.map((chunk) => ({ from: chunk })),
    ],
    field_selection: {
      transaction: ["hash", "from", "to", "value", "block_number"],
      block: ["number", "timestamp"],
    },
    max_num_transactions: PAGE_LIMIT,
  };
  // HyperSync rate-limits, and a backfill is thousands of sequential pages, so
  // a 429 is an expected part of a normal run rather than a failure. Backing
  // off and retrying is the difference between a crawl that finishes and one
  // that dies four hours in.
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
    if (!retryable || attempt >= 12) {
      throw new Error(
        `hypersync ${res.status}: ${(await res.text()).slice(0, 300)}`,
      );
    }
    const wait = Math.min(60_000, 1500 * 2 ** attempt);
    console.warn(`hypersync ${res.status} — retrying in ${wait / 1000}s`);
    await new Promise((r) => setTimeout(r, wait));
  }
}

const lc = (s) => (s || "").toLowerCase();
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * A contract receiving ETH is a payment, not a funding relationship, and the
 * whole point is EOA-to-EOA. We cannot cheaply ask "is this a contract" per
 * address, but we can use the far better proxy the data already gives us: an
 * address that has SENT a transaction has a key behind it. Contracts that
 * receive ETH and never send show up as leaves and are filtered by consumers
 * via `fundsFreshWallet`.
 */
async function ingest(txs, blockTs) {
  if (txs.length === 0) return 0;

  const senders = new Map(); // address -> earliest block seen sending
  for (const t of txs) {
    const from = lc(t.from);
    if (!from) continue;
    const b = Number(t.block_number);
    const prev = senders.get(from);
    if (prev === undefined || b < prev) senders.set(from, b);
  }

  if (senders.size > 0) {
    const values = [...senders]
      .map(([a, b]) => `(${q(a)},${b})`)
      .join(",");
    await psql(
      `INSERT INTO address_first_seen (address, "firstSentBlock") VALUES ${values}
       ON CONFLICT (address) DO UPDATE
       SET "firstSentBlock" = LEAST(address_first_seen."firstSentBlock", EXCLUDED."firstSentBlock");`,
    );
  }

  const rows = [];
  for (const t of txs) {
    // "0x1aa535d3d0c000" — BigInt parses hex, Postgres does not, so it is
    // written out in decimal below.
    const value = BigInt(t.value ?? 0);
    if (value === 0n) continue;
    const from = lc(t.from);
    const to = lc(t.to);
    if (!from || !to || from === to) continue;
    const block = Number(t.block_number);
    const ts = blockTs.get(block) ?? 0;
    rows.push(
      `(${q(t.hash)},${q(from)},${q(to)},${value.toString()},${(
        Number(value) / 1e18
      ).toString()},${block},${ts})`,
    );
  }
  if (rows.length === 0) return 0;

  // Chunked: a single statement with 20k tuples blows past argv limits when
  // shelled through docker exec.
  for (let i = 0; i < rows.length; i += 2000) {
    await psql(
      `INSERT INTO native_transfer (id,"from","to",value,"amountETH","blockNumber","timestamp")
       VALUES ${rows.slice(i, i + 2000).join(",")}
       ON CONFLICT (id) DO NOTHING;`,
    );
  }
  return rows.length;
}

/**
 * Recomputed rather than decided at insert time: a wallet's first outbound
 * transaction may be indexed in a later page than the funding that preceded
 * it, so this can only be settled once the range is in.
 */
async function markFresh() {
  await psql(`
    UPDATE native_transfer n
    SET "fundsFreshWallet" = true
    FROM address_first_seen a
    WHERE a.address = n."to"
      AND a."firstSentBlock" > n."blockNumber"
      AND n."fundsFreshWallet" = false;
  `);
}

/**
 * The wallets worth tracing: everyone who has actually traded a launch. Read
 * from the indexer's own tables so the crawl stays in step with the dataset the
 * dashboard serves, instead of scanning the chain for strangers.
 */
/**
 * The addresses whose funding edges we actually need.
 *
 * `early` (the default) is creators plus the wallets that bought in a launch's
 * first three blocks — about 12k addresses. That is the population the funder
 * hypothesis is about: who paid for the people who show up first.
 *
 * `all` is every address that has ever swapped — 90k of them, which at ~45
 * bytes each and sent for both `to` and `from` is an 8 MB filter against a 2 MB
 * request limit. That is what produced the `hypersync 413` failure, and it was
 * fetching funding edges for tens of thousands of wallets that never appear
 * early in anything.
 */
async function launchpadAddresses(scope = "early") {
  const sql =
    scope === "all"
      ? `SELECT DISTINCT origin FROM "Swap" WHERE origin IS NOT NULL
         UNION
         SELECT DISTINCT address FROM "Creator" WHERE address IS NOT NULL;`
      : `WITH fb AS (
           SELECT s.launch_id, min(s."blockNumber") AS b
           FROM "Swap" s JOIN "Launch" l ON l.id = s.launch_id AND l.pool_id = s.pool_id
           GROUP BY 1)
         SELECT DISTINCT s.origin FROM "Swap" s JOIN fb ON fb.launch_id = s.launch_id
         WHERE s."isBuy" AND s."blockNumber" <= fb.b + 2
         UNION
         SELECT DISTINCT address FROM "Creator" WHERE address IS NOT NULL;`;
  const out = await psql(sql);
  return out
    .split("\n")
    .map((l) => l.trim().toLowerCase())
    .filter((l) => /^0x[0-9a-f]{40}$/.test(l));
}

/** HyperSync rejects an unbounded filter list; 1000 per object is comfortable. */
function chunk(list, size = 1000) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function run(fromBlock, follow) {
  await psql(DDL);

  const addresses = await launchpadAddresses(process.env.FUNDING_SCOPE || "early");
  if (addresses.length === 0) {
    console.error(
      "No launchpad addresses in Postgres yet — run the indexer first.",
    );
    process.exit(1);
  }
  const chunks = chunk(addresses);
  console.log(`tracing ${addresses.length} addresses in ${chunks.length} chunk(s)`);

  let cursor = fromBlock;
  if (cursor === null) {
    const out = await psql(
      `SELECT "blockNumber" FROM funding_cursor WHERE id = 'native';`,
    );
    cursor = Number(out.trim() || DEFAULT_FROM);
  }

  /**
   * Consecutive page failures before giving up entirely.
   *
   * A backfill over 31 million blocks is thousands of sequential pages sharing
   * one API token with the indexer, so a stretch of sustained 429s is a normal
   * event rather than a fault. Exiting on it means a crawl that dies at hour two
   * of eight and loses nothing but does not finish either — the cursor is
   * persisted, so the correct behaviour is to wait longer and carry on.
   */
  let consecutiveFailures = 0;

  for (;;) {
    let page;
    try {
      page = await query(cursor, chunks);
      consecutiveFailures = 0;
    } catch (err) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= 20) throw err;
      const wait = Math.min(300_000, 10_000 * consecutiveFailures);
      console.warn(
        `page failed at block ${cursor} (${consecutiveFailures}/20): ${err.message.slice(0, 120)} — waiting ${wait / 1000}s`,
      );
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    const txs = page.data?.flatMap((b) => b.transactions ?? []) ?? [];
    const blockTs = new Map();
    for (const b of page.data ?? []) {
      for (const blk of b.blocks ?? []) {
        // Both arrive as hex strings ("0x6a4ed3a7"). Number() handles the 0x
        // form; parseInt(x, 10) would silently truncate to 0.
        blockTs.set(Number(blk.number), Number(blk.timestamp));
      }
    }

    const written = await ingest(txs, blockTs);
    const next = Number(page.next_block ?? cursor);
    const head = Number(page.archive_height ?? 0);

    console.log(
      `blocks ${cursor}..${next}${head ? `/${head}` : ""} · ${txs.length} tx · ${written} value transfers`,
    );

    const advanced = next > cursor;
    if (advanced) {
      cursor = next;
      await psql(
        `INSERT INTO funding_cursor (id,"blockNumber") VALUES ('native',${cursor})
         ON CONFLICT (id) DO UPDATE SET "blockNumber" = EXCLUDED."blockNumber";`,
      );
    }

    /**
     * Caught up: settle the fresh-wallet flags, then either stop or idle.
     *
     * `advanced` is captured BEFORE `cursor` is reassigned above. Testing
     * `next <= cursor` here reads the freshly-updated cursor, so it is true on
     * every iteration and the crawl exits after a single page — which is why
     * `native_transfer` has been empty rather than merely unpopulated.
     */
    if (!advanced || (head && cursor >= head)) {
      await markFresh();
      if (!follow) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  await markFresh();
  console.log("done");
}

const [cmd, ...rest] = process.argv.slice(2);
const fromArg = rest.indexOf("--from");
const explicitFrom = fromArg >= 0 ? Number(rest[fromArg + 1]) : null;

if (cmd === "backfill") {
  await run(explicitFrom ?? DEFAULT_FROM, false);
} else if (cmd === "follow") {
  await run(explicitFrom, true);
} else {
  console.error("usage: funding.ts backfill [--from N] | follow");
  process.exit(1);
}
