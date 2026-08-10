#!/usr/bin/env node
// @ts-nocheck
/**
 * Applies and refreshes the derived analytics views (tools/sql/analytics.sql),
 * then tells Hasura they exist so the dashboard can query them over GraphQL.
 *
 *   node tools/analytics.ts apply     # create views + indexes, track in Hasura
 *   node tools/analytics.ts refresh   # recompute (windows are relative to now)
 *   node tools/analytics.ts watch     # refresh on an interval, foreground
 *
 * `apply` is idempotent, and you have to re-run it after `envio dev -r` because
 * a reset drops the whole public schema.
 *
 * Connection: by default everything is routed through `docker exec` into the
 * Envio-managed Postgres container, because that is where this DB actually
 * lives (Envio starts the container itself, there is no compose file). Set
 * DATABASE_URL to talk to a real host instead, in which case `psql` must be on
 * PATH.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const SQL_FILE = join(HERE, "sql", "analytics.sql");

const PG_CONTAINER = process.env.ENVIO_PG_CONTAINER || "envio-postgres";
const PG_USER = process.env.ENVIO_PG_USER || "postgres";
const PG_DB = process.env.ENVIO_PG_DB || "envio-dev";
const HASURA_CONTAINER = process.env.ENVIO_HASURA_CONTAINER || "envio-hasura";
const HASURA_URL = process.env.HASURA_ENDPOINT || "http://localhost:8080";
const DATABASE_URL = process.env.DATABASE_URL || "";

/**
 * Two cadences, because the two view families cost wildly different amounts.
 *
 * `token_window_stats` scans one rolling day (~230k rows) and has to be fresh:
 * it backs a 5m column, so a slow refresh makes that column a lie. The PnL
 * views scan all ~1M swaps and group by 43k wallets, which is ~8s of solid
 * work — running that every 30s next to an indexer writing at chain head is
 * a permanent load for numbers that barely move minute to minute.
 */
const WINDOW_REFRESH_MS = Number(process.env.ANALYTICS_WINDOW_MS || 30_000);
const PNL_REFRESH_MS = Number(process.env.ANALYTICS_PNL_MS || 300_000);

/** Dependency order — wallet_pnl reads wallet_token_pnl. */
const WINDOW_VIEWS = ["token_window_stats"];
const PNL_VIEWS = ["wallet_token_pnl", "wallet_pnl"];
// Funding views depend only on TokenTransfer, which the indexer appends to and
// never rewrites, so they age at the same rate as the PnL family and refresh
// on the same slow cadence.
const FUNDING_VIEWS = ["funding_edge", "wallet_provenance"];
const VIEWS = [...WINDOW_VIEWS, ...PNL_VIEWS, ...FUNDING_VIEWS];

// --- plumbing --------------------------------------------------------------

/** Run SQL and return stdout. Big scripts go over stdin, never argv. */
async function sql(text, { quiet = false } = {}) {
  const args = DATABASE_URL
    ? ["psql", DATABASE_URL, "-v", "ON_ERROR_STOP=1", "-f", "-"]
    : [
        "docker",
        "exec",
        "-i",
        PG_CONTAINER,
        "psql",
        "-U",
        PG_USER,
        "-d",
        PG_DB,
        "-v",
        "ON_ERROR_STOP=1",
        "-f",
        "-",
      ];

  // Promisified execFile hides the child, and we need its stdin, so this one
  // call stays on the callback form.
  return new Promise((resolve, reject) => {
    const proc = execFile(
      args[0],
      args.slice(1),
      { maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        if (!quiet && stderr?.trim()) process.stderr.write(stderr);
        resolve(stdout);
      },
    );
    proc.stdin.end(text);
  });
}

/** Hasura's admin secret is set on the container Envio started; read it back. */
async function hasuraSecret() {
  if (process.env.HASURA_GRAPHQL_ADMIN_SECRET) {
    return process.env.HASURA_GRAPHQL_ADMIN_SECRET;
  }
  try {
    const { stdout } = await exec("docker", [
      "inspect",
      HASURA_CONTAINER,
      "--format",
      "{{range .Config.Env}}{{println .}}{{end}}",
    ]);
    const line = stdout
      .split("\n")
      .find((l) => l.startsWith("HASURA_GRAPHQL_ADMIN_SECRET="));
    return line ? line.slice("HASURA_GRAPHQL_ADMIN_SECRET=".length) : "";
  } catch {
    return "";
  }
}

async function hasuraMetadata(body, secret) {
  const res = await fetch(`${HASURA_URL}/v1/metadata`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(secret ? { "x-hasura-admin-secret": secret } : {}),
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, json };
}

// --- commands --------------------------------------------------------------

async function apply() {
  console.log("• applying tools/sql/analytics.sql");
  const text = await readFile(SQL_FILE, "utf8");
  await sql(text);
  console.log("  views created");

  const secret = await hasuraSecret();
  if (!secret) {
    console.warn(
      "  ! could not read Hasura admin secret — skipping tracking.\n" +
        "    Set HASURA_GRAPHQL_ADMIN_SECRET and re-run to expose the views over GraphQL.",
    );
  } else {
    for (const name of VIEWS) {
      // Track the view, then grant the anonymous role select on it. Envio's
      // Hasura runs with UNAUTHORIZED_ROLE=public, which is the role the
      // dashboard proxy hits, so an untracked-or-unpermissioned view is
      // invisible even though the table is right there.
      const track = await hasuraMetadata(
        {
          type: "pg_track_table",
          args: { source: "default", table: { schema: "public", name } },
        },
        secret,
      );
      const already =
        !track.ok && JSON.stringify(track.json).includes("already-tracked");
      if (!track.ok && !already) {
        console.warn(`  ! track ${name}: ${JSON.stringify(track.json)}`);
        continue;
      }

      const perm = await hasuraMetadata(
        {
          type: "pg_create_select_permission",
          args: {
            source: "default",
            table: { schema: "public", name },
            role: "public",
            permission: {
              columns: "*",
              filter: {},
              // Bounded from the moment the view is tracked, so there is never
              // a window where a fresh `apply` leaves an anonymous caller able
              // to pull the whole view. deploy/harden-hasura.ts owns the final
              // per-table numbers; this is the floor.
              limit: 250,
              allow_aggregations: true,
            },
          },
        },
        secret,
      );
      const permExists =
        !perm.ok && JSON.stringify(perm.json).includes("already-exists");
      if (!perm.ok && !permExists) {
        console.warn(`  ! permission ${name}: ${JSON.stringify(perm.json)}`);
        continue;
      }
      console.log(`  tracked ${name}${already ? " (existing)" : ""}`);
    }

    // Required, not optional: Hasura caches each tracked table's column list.
    // Re-creating a view with new columns leaves the old list in metadata, and
    // the new fields fail validation with "field not found in type" even though
    // the column is right there in Postgres. Reloading re-reads the schema.
    const reload = await hasuraMetadata(
      { type: "reload_metadata", args: { reload_sources: true } },
      secret,
    );
    console.log(
      reload.ok
        ? "  metadata reloaded"
        : `  ! metadata reload: ${JSON.stringify(reload.json)}`,
    );
  }

  await refresh();
}

async function refreshViews(names) {
  // CONCURRENTLY keeps the dashboard readable during the rebuild; it needs the
  // unique index each view declares. The first refresh after `apply` cannot be
  // concurrent (the view has never been populated), so fall back once.
  for (const name of names) {
    try {
      await sql(`REFRESH MATERIALIZED VIEW CONCURRENTLY ${name};`, {
        quiet: true,
      });
    } catch (err) {
      if (/has not been populated/i.test(String(err.message))) {
        await sql(`REFRESH MATERIALIZED VIEW ${name};`, { quiet: true });
      } else {
        throw err;
      }
    }
  }
}

async function refresh({ quiet = false, views = VIEWS } = {}) {
  const t0 = Date.now();
  await refreshViews(views);
  const rows = await sql(
    `SELECT
       (SELECT count(*) FROM token_window_stats) AS tokens,
       (SELECT count(*) FROM wallet_pnl)         AS wallets;`,
    { quiet: true },
  );
  const nums = rows.match(/\d+/g) || [];
  if (!quiet) {
    console.log(
      `• refreshed ${views.length === VIEWS.length ? "all" : views.join(", ")} ` +
        `in ${((Date.now() - t0) / 1000).toFixed(1)}s ` +
        `(${nums[0] ?? "?"} tokens, ${nums[1] ?? "?"} wallets)`,
    );
  }
}

async function watch() {
  console.log(
    `• watching — windows every ${WINDOW_REFRESH_MS / 1000}s, ` +
      `PnL every ${PNL_REFRESH_MS / 1000}s, ctrl-c to stop`,
  );

  let lastPnl = 0;
  for (;;) {
    // The PnL pass piggybacks on a window tick rather than running on its own
    // timer, so the two never overlap and contend for the same table.
    const due = Date.now() - lastPnl >= PNL_REFRESH_MS;
    try {
      await refresh({ views: due ? VIEWS : WINDOW_VIEWS });
      if (due) lastPnl = Date.now();
    } catch (err) {
      console.error(`  ! refresh failed: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, WINDOW_REFRESH_MS));
  }
}

const cmd = process.argv[2] || "apply";
const commands = { apply, refresh, watch };
if (!commands[cmd]) {
  console.error(`unknown command "${cmd}" — expected apply | refresh | watch`);
  process.exit(1);
}
commands[cmd]().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
