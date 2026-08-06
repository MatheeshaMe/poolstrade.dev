#!/usr/bin/env node
/**
 * Puts row limits on the anonymous `public` role.
 *
 * WHY THIS EXISTS
 *
 * Envio tracks each entity table in Hasura and grants the unauthorized role
 * unrestricted select on it. On localhost that is exactly what you want. The
 * moment Hasura is reachable from the internet it means any stranger can send
 *
 *     { Swap { id origin amountUSD priceUSD transactionHash } }
 *
 * and receive 1.1 million rows — a ~1.4 GB response the server has to
 * materialize first. One request, no auth, and the box is gone. Hasura CE has
 * no rate limiting (that is an Enterprise feature), so the row limit on the
 * permission IS the control.
 *
 * A limit does not break the dashboard: every operation in
 * api/_lib/operations.ts already passes an explicit `limit`, and the largest
 * is 200. Aggregations stay enabled so `_aggregate { count }` still works —
 * counts are cheap and do not return rows.
 *
 * Run after `analytics.mjs apply`, and re-run after anything that re-tracks
 * tables (an indexer schema reset does).
 *
 *   node deploy/harden-hasura.mjs
 *   node deploy/harden-hasura.mjs --check   # report only, change nothing
 */

const ENDPOINT = process.env.HASURA_ENDPOINT || "http://localhost:8080";
const SECRET = process.env.HASURA_GRAPHQL_ADMIN_SECRET || "";
const CHECK_ONLY = process.argv.includes("--check");

/**
 * Per-table row ceilings.
 *
 * Chosen against what the dashboard actually asks for, with headroom, not
 * against what feels generous. `Swap` is the dangerous one — it is the biggest
 * table and the live tape only ever wants the newest 25.
 */
const LIMITS = {
  Swap: 200,
  Bid: 200,
  LaunchEvent: 200,
  TokenTrader: 200,
  wallet_token_pnl: 200,
  Launch: 100,
  Token: 100,
  Pool: 100,
  Auction: 100,
  AuctionBidder: 100,
  Creator: 100,
  // The leaderboard already requests 100. A ceiling equal to the request is a
  // trap: raise the query by one and it truncates silently, with no error and
  // no clue why the last row vanished. Every ceiling here sits above what the
  // app actually asks for.
  wallet_pnl: 250,
  token_window_stats: 250,
  TokenHourData: 500,
  LaunchpadDayData: 500,
  raw_events: 50,
  chain_metadata: 10,
  GlobalStats: 10,
  _meta: 10,
};

/** Applied to any tracked table not named above, so new entities are safe by default. */
const DEFAULT_LIMIT = 100;

async function meta(body) {
  const res = await fetch(`${ENDPOINT}/v1/metadata`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(SECRET ? { "x-hasura-admin-secret": SECRET } : {}),
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`${res.status} ${JSON.stringify(json)}`);
  }
  return json;
}

async function main() {
  if (!SECRET) {
    console.warn(
      "! HASURA_GRAPHQL_ADMIN_SECRET is not set — this will only work against " +
        "an unprotected Hasura, which is not what production should look like.",
    );
  }

  const exported = await meta({ type: "export_metadata", args: {} });
  const sources = exported.sources ?? [];

  let changed = 0;
  let alreadyOk = 0;
  const report = [];

  for (const source of sources) {
    for (const t of source.tables ?? []) {
      const name = t.table.name;
      const schema = t.table.schema ?? "public";
      const perm = (t.select_permissions ?? []).find((p) => p.role === "public");
      if (!perm) continue;

      const want = LIMITS[name] ?? DEFAULT_LIMIT;
      const have = perm.permission.limit ?? null;

      if (have === want) {
        alreadyOk += 1;
        continue;
      }

      report.push({ name, from: have ?? "UNLIMITED", to: want });
      if (CHECK_ONLY) continue;

      // There is no "update permission" verb — drop and recreate.
      await meta({
        type: "pg_drop_select_permission",
        args: { source: source.name, table: { schema, name }, role: "public" },
      });
      await meta({
        type: "pg_create_select_permission",
        args: {
          source: source.name,
          table: { schema, name },
          role: "public",
          permission: {
            columns: "*",
            filter: {},
            limit: want,
            allow_aggregations: true,
          },
        },
      });
      changed += 1;
    }
  }

  for (const r of report) {
    console.log(`  ${r.name.padEnd(22)} ${String(r.from).padStart(9)} -> ${r.to}`);
  }

  if (CHECK_ONLY) {
    console.log(
      report.length === 0
        ? `✓ all ${alreadyOk} public permissions already bounded`
        : `! ${report.length} table(s) need limits — re-run without --check`,
    );
    process.exit(report.length === 0 ? 0 : 1);
  }

  console.log(
    `✓ bounded ${changed} table(s), ${alreadyOk} already correct. ` +
      "The public role can no longer be asked for an unbounded result set.",
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
