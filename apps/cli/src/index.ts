#!/usr/bin/env -S node --experimental-strip-types
/**
 * The one entry point.
 *
 *   platform status                  what exists, per venue
 *   platform generate [venue|--all]  materialise venue indexers
 *   platform ingest <venue|--all>    index into the venue's own schema
 *   platform verify                  invariants and self-tests
 *
 * ---------------------------------------------------------------------------
 * The rule this file exists to enforce: nothing here can damage the launchpad
 * dataset in `public`.
 *
 * `generate` refuses any venue whose schema is `public`. `ingest` runs
 * `envio start`, never `envio dev` — dev manages Docker and deletes the
 * database for its directory, which would take down the container the
 * launchpad is syncing into. That distinction is the whole safety model, and
 * it is a hard check here rather than a comment.
 * ---------------------------------------------------------------------------
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateAll, generateVenue, readApiToken } from "@platform/ingest/generate.js";
import { MANAGED, VENUES, venue } from "@platform/domain/venues.js";
import type { VenueConfig } from "@platform/domain/venues.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const VENUE_DIR = join(ROOT, "indexers/venues");

const PG_CONTAINER = process.env.ENVIO_PG_CONTAINER ?? "envio-postgres";
const PG_USER = process.env.ENVIO_PG_USER ?? "postgres";
const PG_DB = process.env.ENVIO_PG_DB ?? "envio-dev";

function psql(sql: string): string | null {
  const r = spawnSync(
    "docker",
    ["exec", "-i", PG_CONTAINER, "psql", "-U", PG_USER, "-d", PG_DB, "-t", "-A", "-F", "|", "-c", sql],
    { encoding: "utf8" },
  );
  return r.status === 0 ? r.stdout.trim() : null;
}

interface Progress {
  pools: number;
  swaps: number;
  at: number;
  head: number;
}

function progressOf(v: VenueConfig): Progress | null {
  const q = v.schema === "public" ? '"Pool"' : `${v.schema}."Pool"`;
  const s = v.schema === "public" ? '"Swap"' : `${v.schema}."Swap"`;
  const meta = v.schema === "public" ? "chain_metadata" : `${v.schema}.chain_metadata`;
  const out = psql(
    `SELECT (SELECT count(*) FROM ${q}), (SELECT count(*) FROM ${s}),
            (SELECT coalesce(max(latest_processed_block),0) FROM ${meta}),
            (SELECT coalesce(max(block_height),0) FROM ${meta});`,
  );
  if (!out) return null;
  const [pools, swaps, at, head] = out.split("|").map(Number);
  return { pools: pools ?? 0, swaps: swaps ?? 0, at: at ?? 0, head: head ?? 0 };
}

function cmdStatus(): void {
  console.log("");
  console.log("  venue           schema      pools        swaps    progress");
  for (const v of Object.values(VENUES)) {
    const p = progressOf(v);
    if (!p) {
      console.log(`  ${v.id.padEnd(15)} ${v.schema.padEnd(11)} not indexed`);
      continue;
    }
    const pct = p.head > 0 ? ((100 * p.at) / p.head).toFixed(1) : "0.0";
    console.log(
      `  ${v.id.padEnd(15)} ${v.schema.padEnd(11)}${p.pools.toLocaleString().padStart(7)}` +
        `${p.swaps.toLocaleString().padStart(13)}${(pct + "%").padStart(11)}`,
    );
  }
  console.log("");
}

function cmdGenerate(which: string | undefined): void {
  const opts = { root: ROOT, outDir: VENUE_DIR, apiToken: readApiToken(ROOT) };
  if (!opts.apiToken) {
    console.warn("  warning: no ENVIO_API_TOKEN found in indexers/envio/.env");
  }
  const dirs = !which || which === "--all" ? generateAll(opts) : [generateVenue(which, opts)];
  for (const d of dirs) console.log(`  generated ${d.replace(ROOT + "/", "")}`);
}

/**
 * Launch venues. Staggered, because `envio start` runs codegen first and
 * several racing over the same node_modules state makes some exit 1.
 */
function cmdIngest(names: readonly string[]): void {
  const list = names.length === 0 || names[0] === "--all" ? MANAGED : names;
  for (const n of list) {
    const v = venue(n);
    if (v.schema === "public") {
      console.error(`  refusing ${n}: it owns the launchpad schema. Use the launchpad indexer.`);
      process.exitCode = 1;
      return;
    }
  }

  const children = new Map<string, ReturnType<typeof spawn>>();
  let delay = 0;
  for (const n of list) {
    const dir = join(VENUE_DIR, n);
    if (!existsSync(join(dir, "config.yaml"))) {
      console.error(`  ${n} is not generated. Run: platform generate ${n}`);
      process.exitCode = 1;
      return;
    }
    setTimeout(() => {
      // `envio start`, never `envio dev`. dev deletes the database.
      const c = spawn("npx", ["envio", "start"], { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
      children.set(n, c);
      c.stderr?.on("data", (d: Buffer) => {
        const t = String(d).trim();
        if (t) console.error(`  [${n}] ${t.split("\n")[0]?.slice(0, 160)}`);
      });
      c.on("exit", (code) => {
        if (code !== 0 && code !== null) console.error(`  [${n}] exited ${code}`);
        children.delete(n);
      });
    }, delay);
    delay += 8000;
  }

  console.log(`\n  ingesting ${list.length} venue(s): ${list.join(", ")}`);
  console.log("  polling every 60s — ctrl-c stops all of them\n");

  const tick = (): void => {
    const stamp = new Date().toISOString().slice(11, 19);
    const parts = list.map((n) => {
      const p = progressOf(venue(n));
      if (!p) return `${n} —`;
      const pct = p.head > 0 ? ((100 * p.at) / p.head).toFixed(1) : "0.0";
      return `${n} ${pct}% ${p.swaps.toLocaleString()} swaps`;
    });
    console.log(`  [${stamp}] ${parts.join("  ·  ")}`);
  };
  const timer = setInterval(tick, 60_000);

  const shutdown = (): void => {
    clearInterval(timer);
    console.log("\n  stopping…");
    for (const [, c] of children) c.kill("SIGTERM");
    setTimeout(() => process.exit(0), 2000);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const [cmd, ...rest] = process.argv.slice(2);

try {
  switch (cmd ?? "status") {
    case "status":
      cmdStatus();
      break;
    case "generate":
      cmdGenerate(rest[0]);
      break;
    case "ingest":
      cmdIngest(rest);
      break;
    default:
      console.error(`unknown command: ${cmd}\nuse: status | generate | ingest`);
      process.exitCode = 1;
  }
} catch (err) {
  console.error(`\n${(err as Error).message}\n`);
  process.exitCode = 1;
}
