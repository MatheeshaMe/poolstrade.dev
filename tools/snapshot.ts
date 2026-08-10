#!/usr/bin/env node
// @ts-nocheck
/**
 * Snapshot and restore the indexed Envio Postgres.
 *
 *   node tools/snapshot.ts save [label]      # pg_dump the whole DB to snapshots/
 *   node tools/snapshot.ts list              # what snapshots exist, and how full
 *   node tools/snapshot.ts restore <file>    # load one back (needs --yes)
 *
 * Why this exists.
 *
 * The indexed rows live in the Docker volume `envio-postgres-data`, which Envio
 * creates and owns. That volume survives a container restart and it survives
 * `npm run envio:stop` — stopping the indexer does NOT lose data. What loses
 * data is:
 *
 *   npm run envio:reset   → `envio dev -r`: drops the schema, re-indexes from
 *                            start_block. Also happens implicitly whenever
 *                            schema.graphql or config.yaml changes, because the
 *                            stored config hash no longer matches.
 *   npm run envio:clean   → `envio stop`: tears down the containers AND the
 *                            volume. Nothing is left.
 *
 * Both are one keystroke away from a full re-index of ~25M blocks, which with
 * the wildcard ERC-20 Transfer handler is many hours. A dump is a few seconds
 * and a few hundred MB. Take one whenever the indexer reaches the head and
 * before touching schema.graphql.
 *
 * Connection follows tools/analytics.ts: `docker exec` into the Envio-managed
 * container by default, or DATABASE_URL to talk to a real host, in which case
 * pg_dump/pg_restore must be on PATH.
 */

import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const SNAP_DIR = process.env.SNAPSHOT_DIR || join(ROOT, "snapshots");

const PG_CONTAINER = process.env.ENVIO_PG_CONTAINER || "envio-postgres";
const PG_USER = process.env.ENVIO_PG_USER || "postgres";
const PG_DB = process.env.ENVIO_PG_DB || "envio-dev";
const DATABASE_URL = process.env.DATABASE_URL || "";

const INDEXER_PORT = process.env.ENVIO_INDEXER_PORT || "9898";

/**
 * Entity tables worth reporting on. Not a filter for the dump — the dump is
 * always the whole database, including envio_chains, so a restore resumes from
 * the checkpoint instead of re-indexing. These are only what gets printed.
 */
const COUNTED = [
  "Launch",
  "Token",
  "Pool",
  "Swap",
  "Auction",
  "Bid",
  "TokenTransfer",
  "TokenTrader",
];

// --- plumbing --------------------------------------------------------------

function run(cmd, args, { stdout, stdin } = {}) {
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, {
      stdio: [stdin ? "pipe" : "ignore", stdout ? "pipe" : "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (err += d));

    if (stdout) child.stdout.pipe(stdout);
    else {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => (out += d));
    }
    if (stdin) stdin.pipe(child.stdin);

    child.on("error", rej);
    child.on("close", (code) => {
      // pg_restore reports benign "does not exist, skipping" noise on --clean.
      if (code !== 0) rej(new Error(`${cmd} exited ${code}\n${err.trim() || "(no stderr)"}`));
      else res({ out, err });
    });
  });
}

/** Run SQL, return stdout. Scripts go over stdin, never argv. */
function sql(text) {
  const args = DATABASE_URL
    ? ["psql", DATABASE_URL, "-tA", "-v", "ON_ERROR_STOP=1", "-f", "-"]
    : ["docker", "exec", "-i", PG_CONTAINER, "psql", "-U", PG_USER, "-d", PG_DB, "-tA", "-v", "ON_ERROR_STOP=1", "-f", "-"];

  return new Promise((res, rej) => {
    const child = spawn(args[0], args.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => (err += d));
    child.on("error", rej);
    child.on("close", (code) =>
      code === 0 ? res(out) : rej(new Error(`psql exited ${code}\n${err.trim() || "(no stderr)"}`)),
    );
    child.stdin.end(text);
  });
}

const dumpArgv = () =>
  DATABASE_URL
    ? ["pg_dump", [DATABASE_URL, "-Fc", "-Z", "3"]]
    : ["docker", ["exec", PG_CONTAINER, "pg_dump", "-U", PG_USER, "-d", PG_DB, "-Fc", "-Z", "3"]];

const restoreArgv = () =>
  DATABASE_URL
    ? ["pg_restore", [
        "-d", DATABASE_URL, "--clean", "--if-exists", "--no-owner", "--no-acl", "--single-transaction",
      ]]
    : ["docker", [
        "exec", "-i", PG_CONTAINER, "pg_restore",
        "-U", PG_USER, "-d", PG_DB,
        "--clean", "--if-exists", "--no-owner", "--no-acl", "--single-transaction",
      ]];

const human = (n) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e3).toFixed(0)} KB`;

/** Is an indexer holding the port? Restoring under a live writer corrupts state. */
function indexerRunning() {
  return new Promise((res) => {
    const child = spawn("lsof", ["-ti", `:${INDEXER_PORT}`], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => res(false));
    child.on("close", () => res(out.trim().length > 0));
  });
}

async function dbState() {
  const counts = COUNTED.map((t) => `(select count(*) from "${t}")`).join(",");
  const row = await sql(
    `select ${counts},
            coalesce((select max(progress_block) from envio_chains), 0),
            coalesce((select max(source_block)   from envio_chains), 0);`,
  );
  const cells = row.trim().split("|");
  const out = { counts: {}, progressBlock: 0, headBlock: 0 };
  COUNTED.forEach((t, i) => (out.counts[t] = Number(cells[i] || 0)));
  out.progressBlock = Number(cells[COUNTED.length] || 0);
  out.headBlock = Number(cells[COUNTED.length + 1] || 0);
  return out;
}

function summarize(meta) {
  const c = meta.counts || {};
  const pct =
    meta.headBlock > 0 ? ` (${((meta.progressBlock / meta.headBlock) * 100).toFixed(1)}% of head)` : "";
  return (
    `  block ${meta.progressBlock.toLocaleString()} / ${meta.headBlock.toLocaleString()}${pct}\n` +
    `  ${COUNTED.map((t) => `${t} ${(c[t] ?? 0).toLocaleString()}`).join("  ·  ")}`
  );
}

// --- commands --------------------------------------------------------------

async function save(label) {
  await mkdir(SNAP_DIR, { recursive: true });

  const state = await dbState();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const slug = label ? `-${String(label).replace(/[^a-zA-Z0-9._-]/g, "_")}` : "";
  const name = `envio-${stamp}-b${state.progressBlock}${slug}`;
  const file = join(SNAP_DIR, `${name}.dump`);

  console.log(`Dumping ${DATABASE_URL ? "DATABASE_URL" : `${PG_CONTAINER}:${PG_DB}`} → ${file}`);
  console.log(summarize(state));

  // A snapshot taken mid-sync is a valid restore point, just an incomplete one.
  // Say so rather than silently producing a file that looks authoritative.
  if (state.headBlock > 0 && state.progressBlock < state.headBlock - 5_000)
    console.log(`  note: indexer is still catching up — this snapshot is a partial history\n`);

  const [cmd, args] = dumpArgv();
  const sink = createWriteStream(file);
  try {
    await run(cmd, args, { stdout: sink });
    await new Promise((res, rej) => sink.on("close", res).on("error", rej));
  } catch (e) {
    await unlink(file).catch(() => {});
    throw e;
  }

  const { size } = await stat(file);
  const meta = { ...state, file: `${name}.dump`, label: label || null, bytes: size, createdAt: new Date().toISOString() };
  await writeFile(join(SNAP_DIR, `${name}.json`), `${JSON.stringify(meta, null, 2)}\n`);

  console.log(`\nSaved ${human(size)} → ${file}`);
  console.log(`Restore with:  node tools/snapshot.ts restore ${name}.dump --yes`);
}

async function list() {
  let files;
  try {
    files = (await readdir(SNAP_DIR)).filter((f) => f.endsWith(".dump")).sort();
  } catch {
    console.log(`No snapshots (${SNAP_DIR} does not exist). Take one with: npm run snapshot`);
    return;
  }
  if (!files.length) {
    console.log(`No snapshots in ${SNAP_DIR}. Take one with: npm run snapshot`);
    return;
  }
  console.log(`${files.length} snapshot(s) in ${SNAP_DIR}\n`);
  for (const f of files) {
    const { size } = await stat(join(SNAP_DIR, f));
    let meta = null;
    try {
      meta = JSON.parse(await readFile(join(SNAP_DIR, f.replace(/\.dump$/, ".json")), "utf8"));
    } catch {
      /* sidecar missing — still restorable, just undocumented */
    }
    console.log(`${f}  ${human(size)}${meta?.label ? `  [${meta.label}]` : ""}`);
    if (meta) console.log(summarize(meta));
    console.log("");
  }
}

async function restore(argFile, confirmed) {
  if (!argFile) throw new Error("restore needs a snapshot file: node tools/snapshot.ts restore <file>");
  const file = argFile.includes("/") ? resolve(argFile) : join(SNAP_DIR, argFile);
  const { size } = await stat(file); // throws with a clear ENOENT if wrong

  let meta = null;
  try {
    meta = JSON.parse(await readFile(file.replace(/\.dump$/, ".json"), "utf8"));
  } catch {
    /* optional */
  }

  const current = await dbState().catch(() => null);

  console.log(`Restore  ${file}  (${human(size)})`);
  if (meta) console.log(summarize(meta));
  console.log(`\ninto     ${DATABASE_URL ? "DATABASE_URL" : `${PG_CONTAINER}:${PG_DB}`}`);
  if (current) console.log(summarize(current));

  if (!confirmed) {
    console.error(
      `\nThis OVERWRITES every table in ${PG_DB}, including whatever is indexed right now.\n` +
        `Re-run with --yes if that is what you want.`,
    );
    process.exit(1);
  }
  if (await indexerRunning()) {
    console.error(
      `\nAn indexer is live on port ${INDEXER_PORT}. Restoring underneath a running writer\n` +
        `leaves the checkpoint and the rows disagreeing. Stop it first:  npm run envio:stop`,
    );
    process.exit(1);
  }

  const [cmd, args] = restoreArgv();
  await run(cmd, args, { stdin: createReadStream(file) });

  const after = await dbState();
  console.log(`\nRestored.`);
  console.log(summarize(after));
  console.log(
    `\nDerived views are not in the dump path Hasura tracks — re-apply them:\n` +
      `  npm run analytics:apply`,
  );
}

// --- entry -----------------------------------------------------------------

const [, , cmd, ...rest] = process.argv;
const confirmed = rest.includes("--yes");
const positional = rest.filter((a) => !a.startsWith("--"));

try {
  if (cmd === "save") await save(positional[0]);
  else if (cmd === "list") await list();
  else if (cmd === "restore") await restore(positional[0], confirmed);
  else {
    console.log(
      `usage:\n` +
        `  node tools/snapshot.ts save [label]\n` +
        `  node tools/snapshot.ts list\n` +
        `  node tools/snapshot.ts restore <file> --yes\n`,
    );
    process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  console.error(`\n${e.message}`);
  process.exit(1);
}
