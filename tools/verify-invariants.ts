#!/usr/bin/env node
// @ts-nocheck
/**
 * Aggregate-vs-rows invariants for the Envio dataset.
 *
 * Rows are the source of truth: they are keyed by (txHash, logIndex) or by
 * entity id, so a replay overwrites them idempotently. Counters are not — a
 * counter is a read-modify-write, and every one of them is a chance to count
 * something that was never written, or to write a stale snapshot over a
 * neighbour's increment.
 *
 * Both failure modes were real here, found on a partial backfill:
 *   - Auction.bidCount/exitCount/claimCount ran ~4% ahead of their Bid rows
 *   - GlobalStats.totalCreators said 307 while only 175 Creator rows existed,
 *     because getOrCreateCreator incremented the counter and returned an object
 *     that handleFactoryTokenCreated never saved
 *
 * Neither is visible to `crosscheck.ts` if both indexers share the mistake, and
 * neither throws. This is the check that makes them loud.
 *
 * Requires the local Envio Postgres (docker). Usage: npm run verify:invariants
 */

import { execFileSync } from "node:child_process";

let failures = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const fail = (m) => {
  failures++;
  console.log(`  FAIL  ${m}`);
};

function container() {
  const id = execFileSync("docker", ["ps", "-qf", "name=envio-postgres"], {
    encoding: "utf8",
  }).trim().split("\n")[0];
  if (!id) throw new Error("envio-postgres container is not running (npm run envio:dev)");
  return id;
}

function sql(q) {
  return execFileSync(
    "docker",
    ["exec", container(), "psql", "-U", "postgres", "-d", "envio-dev", "-t", "-A", "-F", "\t", "-c", q],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
  )
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t"));
}

const one = (q) => Number(sql(q)[0][0]);

console.log("\nAggregate-vs-rows invariants (Envio)\n");

const head = sql(`SELECT "latest_processed_block","block_height" FROM chain_metadata LIMIT 1`)[0];
console.log(
  `Indexer at ${Number(head[0]).toLocaleString()} / ${Number(head[1]).toLocaleString()}\n`
);

// ---------------------------------------------------------------------------
console.log("Counter == row count");

const pairs = [
  ["GlobalStats.totalCreators", `SELECT "totalCreators" FROM "GlobalStats" WHERE id='1'`, `SELECT count(*) FROM "Creator"`],
  ["GlobalStats.totalLaunches", `SELECT "totalLaunches" FROM "GlobalStats" WHERE id='1'`, `SELECT count(*) FROM "Launch"`],
  ["GlobalStats.totalAuctions", `SELECT "totalAuctions" FROM "GlobalStats" WHERE id='1'`, `SELECT count(*) FROM "Auction"`],
  ["GlobalStats.totalSwaps", `SELECT "totalSwaps" FROM "GlobalStats" WHERE id='1'`, `SELECT count(*) FROM "Swap"`],
  ["GlobalStats.totalTokens", `SELECT "totalTokens" FROM "GlobalStats" WHERE id='1'`, `SELECT count(*) FROM "Token"`],
];
for (const [name, aggQ, rowQ] of pairs) {
  const a = one(aggQ);
  const r = one(rowQ);
  if (a === r) ok(`${name} == ${r.toLocaleString()} rows`);
  else fail(`${name} = ${a.toLocaleString()} but ${r.toLocaleString()} rows (${a > r ? "+" : ""}${a - r})`);
}

// ---------------------------------------------------------------------------
console.log("\nPer-entity aggregates");

const mismatches = [
  [
    "Auction.bidCount vs SUBMITTED rows",
    `SELECT count(*) FROM "Auction" a WHERE a."bidCount" <> (SELECT count(*) FROM "Bid" b WHERE b.auction_id=a.id AND b.kind='SUBMITTED')`,
  ],
  [
    "Auction.exitCount vs EXITED rows",
    `SELECT count(*) FROM "Auction" a WHERE a."exitCount" <> (SELECT count(*) FROM "Bid" b WHERE b.auction_id=a.id AND b.kind='EXITED')`,
  ],
  [
    "Auction.claimCount vs CLAIMED rows",
    `SELECT count(*) FROM "Auction" a WHERE a."claimCount" <> (SELECT count(*) FROM "Bid" b WHERE b.auction_id=a.id AND b.kind='CLAIMED')`,
  ],
  [
    "Auction.grossBidWei vs SUM(Bid.shares)",
    `SELECT count(*) FROM "Auction" a WHERE a."grossBidWei" <> (SELECT COALESCE(sum(b.shares),0) FROM "Bid" b WHERE b.auction_id=a.id)`,
  ],
  [
    "Auction.exitedBidWei vs SUM(Bid.refund)",
    `SELECT count(*) FROM "Auction" a WHERE a."exitedBidWei" <> (SELECT COALESCE(sum(b.refund),0) FROM "Bid" b WHERE b.auction_id=a.id)`,
  ],
  [
    // Token.txCount counts CANONICAL-pool swaps only, by design: anyone can
    // open a second v4 pool for a launched token, and it must not be able to
    // move the headline numbers. Swap rows are written for every pool (32k+ of
    // them are non-canonical), so a raw row count is the wrong comparison.
    "Token.txCount vs canonical-pool Swap rows",
    `SELECT count(*) FROM "Token" t
     WHERE t."txCount" <> (
       SELECT count(*) FROM "Swap" s
       JOIN "Launch" l ON l.id = s.launch_id
       WHERE s.token_id = t.id AND (l.pool_id IS NULL OR l.pool_id = s.pool_id))`,
  ],
  [
    "Creator.launchCount vs Launch rows",
    `SELECT count(*) FROM "Creator" c WHERE c."launchCount" <> (SELECT count(*) FROM "Launch" l WHERE l.creator_id=c.id)`,
  ],
];
for (const [name, q] of mismatches) {
  const n = one(q);
  if (n === 0) ok(`${name}: no mismatches`);
  else fail(`${name}: ${n} entities disagree`);
}

// ---------------------------------------------------------------------------
console.log("\nCounter drift note");
console.log(
  "  note  GlobalStats counters are accumulated in handlers (read-modify-write).\n" +
  "        They are known to drift a few counts below the row totals and are\n" +
  "        tracked here rather than trusted. Row counts are authoritative; the\n" +
  "        plan moves these aggregates to the scoring service, derived by SQL."
);

console.log("\nDemand sanity");

const uf = one(`SELECT count(*) FROM "Auction" WHERE "underflowCount" > 0`);
if (uf === 0) ok("underflowCount == 0 everywhere (unit interpretation holds)");
else fail(`${uf} auctions clamped a negative net — refunds exceeded deposits`);

const negNet = one(`SELECT count(*) FROM "Auction" WHERE "netBidWei" < 0`);
if (negNet === 0) ok("no negative netBidWei");
else fail(`${negNet} auctions with negative netBidWei`);

const badDelta = one(
  `SELECT count(*) FROM "Auction" a WHERE a."netBidWei" <> (SELECT COALESCE(sum(b."quoteDelta"),0) FROM "Bid" b WHERE b.auction_id=a.id)`
);
if (badDelta === 0) ok("netBidWei == SUM(Bid.quoteDelta) for every auction");
else fail(`${badDelta} auctions where netBidWei != SUM(quoteDelta)`);

// ---------------------------------------------------------------------------
console.log("\nTradability model");

const ghost = one(
  `SELECT count(*) FROM "Launch" WHERE "hasTraded" = true AND "isTradeable" = false`
);
if (ghost === 0) ok("no launch has traded while marked not tradeable");
else fail(`${ghost} launches traded but isTradeable = false`);

const nullPool = one(`SELECT count(*) FROM "Launch" WHERE "hasTraded" = true AND pool_id IS NULL`);
if (nullPool === 0) ok("every traded launch has a linked pool");
else fail(`${nullPool} traded launches still have pool_id = NULL`);

console.log(`\n${failures === 0 ? "PASS" : `FAIL — ${failures} invariant(s)`}`);
process.exit(failures === 0 ? 0 : 1);
