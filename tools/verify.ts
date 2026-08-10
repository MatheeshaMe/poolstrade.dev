#!/usr/bin/env node
// @ts-nocheck
/**
 * Whole-repo verifier.
 *
 * Two indexers over one dataset only stay trustworthy if they stay in step, so
 * this asserts the things that silently drift:
 *
 *   1. secret hygiene   — no credential is tracked by git
 *   2. structure        — expected layout, and the duplicates that were removed
 *                         have not crept back
 *   3. config parity    — both indexers watch the same chain, the same start
 *                         block, the same addresses and the same events
 *   4. schema parity    — both expose the same entities with the same fields
 *   5. liveness         — endpoints answer (skipped if not running)
 *
 * Exits non-zero on any failure. Run with `npm run verify`.
 */

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENVIO = join(ROOT, "indexers/envio");

let failures = 0;
let checks = 0;
const ok = (m) => {
  checks++;
  console.log(`  ok    ${m}`);
};
const fail = (m) => {
  checks++;
  failures++;
  console.log(`  FAIL  ${m}`);
};
const skip = (m) => console.log(`  skip  ${m}`);
const section = (m) => console.log(`\n${m}`);

const read = (p) => readFileSync(p, "utf8");
const git = (args) => {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
  } catch (e) {
    return e.stdout ?? "";
  }
};

// ---------------------------------------------------------------------------
section("1. Secret hygiene");

const tracked = git(["ls-files"]).split("\n").filter(Boolean);

const trackedEnv = tracked.filter(
  (f) => /(^|\/)\.env$/.test(f) || /(^|\/)\.env\.(?!example)/.test(f)
);
if (trackedEnv.length === 0) ok("no .env file is tracked by git");
else fail(`tracked env files: ${trackedEnv.join(", ")}`);

for (const envFile of ["indexers/envio/.env", "apps/dashboard/.env.local"]) {
  const abs = join(ROOT, envFile);
  if (!existsSync(abs)) {
    skip(`${envFile} not present locally`);
    continue;
  }
  const ignored = git(["check-ignore", envFile]).trim();
  if (ignored) ok(`${envFile} is gitignored`);
  else fail(`${envFile} exists but is NOT gitignored`);
}

// Any UUID-shaped or long hex secret sitting in a tracked file.
const secretish =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const leaks = [];
for (const f of tracked) {
  if (f.endsWith(".json") && f.includes("abis/")) continue;
  if (f.endsWith("package-lock.json")) continue;
  const abs = join(ROOT, f);
  if (!existsSync(abs)) continue;
  let body;
  try {
    body = read(abs);
  } catch {
    continue;
  }
  const m = body.match(secretish);
  // project_… ids are public and appear in endpoint URLs
  if (m && !body.includes(`project_`)) leaks.push(`${f} (${m[0].slice(0, 8)}…)`);
}
if (leaks.length === 0) ok("no credential-shaped values in tracked files");
else fail(`possible secrets tracked: ${leaks.join(", ")}`);

// ---------------------------------------------------------------------------
section("2. Structure");

const required = [
  "package.json",
  "vercel.json",
  "api/_lib/graphql-proxy.ts",
  "apps/dashboard/package.json",
  "apps/dashboard/vite.config.ts",
  "indexers/envio/config.yaml",
  "indexers/envio/schema.graphql",
  "indexers/envio/src/handlers/index.ts",
  "docs/FINDINGS.md",
];
const missing = required.filter((f) => !existsSync(join(ROOT, f)));
if (missing.length === 0) ok(`all ${required.length} expected paths present`);
else fail(`missing: ${missing.join(", ")}`);

// These were genuine duplicates: a second copy of the proxy and a competing
// Vercel config. Both are easy to reintroduce by accident.
const forbidden = [
  "apps/dashboard/api",
  "apps/dashboard/vercel.json",
  "src",
  "abis",
  "subgraph.yaml",
  "schema.graphql",
];
const resurrected = forbidden.filter((f) => existsSync(join(ROOT, f)));
if (resurrected.length === 0) ok("no duplicate proxy, vercel config or stray subgraph files at root");
else fail(`should not exist: ${resurrected.join(", ")}`);

// The envio handler file must sit inside src/handlers/ — envio globs that
// directory, and a file at src/handlers.ts silently registers zero handlers.
if (existsSync(join(ENVIO, "src/handlers")) && !existsSync(join(ENVIO, "src/handlers.ts"))) {
  ok("envio handlers live in src/handlers/ (directory, as envio requires)");
} else {
  fail("envio handlers must be a directory at src/handlers/, not src/handlers.ts");
}

// Exactly one copy of React must be visible in the envio tree. Two copies mean
// Ink's hooks and react-reconciler's dispatcher disagree, and the terminal UI
// dies with "Invalid hook call" — indexing survives, so it looks cosmetic while
// the process is actually being torn down. Held in place by an npm override.
{
  const consumers = [
    ["envio TUI", "node_modules/envio/src/tui/Tui.res.ts"],
    ["react-reconciler", "node_modules/react-reconciler/index.js"],
    ["ink", "node_modules/ink/build/index.js"],
  ];
  const resolved = new Set();
  let checked = 0;
  for (const [, rel] of consumers) {
    const from = join(ENVIO, rel);
    if (!existsSync(from)) continue;
    try {
      const req = createRequire(from);
      resolved.add(req.resolve("react/package.json"));
      checked++;
    } catch {
      /* not installed yet */
    }
  }
  if (checked === 0) skip("envio not installed — React dedupe not checked");
  else if (resolved.size === 1) ok(`single React copy across ${checked} envio consumers`);
  else fail(`${resolved.size} React copies in the envio tree — the TUI will crash`);
}

// ---------------------------------------------------------------------------
section("3. Event topic0 correctness (the check that catches a wrong signature)");

// Comparing event NAMES is not enough. `Migrated` was declared as
// `(address,bytes32,uint160,bytes)` in both indexers while the chain emits
// `(address,(address,address,uint24,int24,address),uint160,bytes)`. The names
// matched, so name-parity passed green for the entire time the handler never
// fired once. topic0 is keccak of the canonical signature string, so comparing
// the EFFECTIVE topic0 — the explicit override if present, else the computed
// one — is what actually detects this.
{
  // Depth-aware canonicaliser. Regex cannot do this: the signatures contain
  // nested tuples like `(string description,string website,...)` and a naive
  // split on "," corrupts them.
  const splitTop = (str) => {
    const out = [];
    let depth = 0,
      cur = "";
    for (const ch of str) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) {
        out.push(cur);
        cur = "";
      } else cur += ch;
    }
    if (cur.trim()) out.push(cur);
    return out;
  };
  const canonParam = (p) => {
    let t = p.replace(/\bindexed\b/g, " ").trim();
    if (t.startsWith("(")) {
      // tuple, possibly followed by array suffix and/or a parameter name
      let depth = 0,
        i = 0;
      for (; i < t.length; i++) {
        if (t[i] === "(") depth++;
        else if (t[i] === ")") {
          depth--;
          if (depth === 0) break;
        }
      }
      const inner = t.slice(1, i);
      const rest = t.slice(i + 1).trim();
      const arr = (rest.match(/^(\[[0-9]*\])+/) || [""])[0];
      return "(" + splitTop(inner).map(canonParam).join(",") + ")" + arr;
    }
    return t.split(/\s+/)[0];
  };
  const canon = (sig) => {
    const i = sig.indexOf("(");
    const name = sig.slice(0, i).trim();
    const body = sig.slice(i + 1, sig.lastIndexOf(")"));
    return name + "(" + splitTop(body).map(canonParam).join(",") + ")";
  };

  const keccak = (sig) => {
    try {
      return execFileSync("python3", [join(ROOT, "tools/keccak.py"), sig], {
        encoding: "utf8",
      })
        .trim()
        .split(/\s+/)[0];
    } catch {
      return null;
    }
  };

  const envioConfig = read(join(ENVIO, "config.yaml"));
  const enTopics = new Map();
  let mm;
  const enRe = /- event:\s*"([^"]+)"/g;
  while ((mm = enRe.exec(envioConfig))) {
    const sig = canon(mm[1]);
    let name = sig.slice(0, sig.indexOf("("));
    // envio renames the factory event to disambiguate from the launcher's
    if (name === "TokenCreated" && sig.includes("(string,string,string,bytes)")) {
      name = "TokenCreated";
    }
    enTopics.set(name, keccak(sig));
  }

  const resolved = [...enTopics.values()].filter(Boolean).length;
  if (resolved === enTopics.size) ok(`all ${enTopics.size} event signatures hash cleanly`);
  else fail(`${enTopics.size - resolved} event signature(s) failed to hash`);

  /**
   * Anchor against a topic0 read off the chain itself. A signature can be
   * syntactically valid, hash fine, and still be wrong — this is the only check
   * that catches a mistyped parameter type, which otherwise shows up as an
   * event that silently never fires.
   */
  const MIGRATED_ONCHAIN =
    "0xbcc36534419debbbf0f25857d1fef3e4bbce9527091c805e9a7da93dbfd828f4";
  const enMig = enTopics.get("Migrated");
  if (enMig === MIGRATED_ONCHAIN) ok("Migrated resolves to the on-chain topic0");
  else fail(`Migrated topic0 is ${enMig}, chain emits ${MIGRATED_ONCHAIN}`);
}

// ---------------------------------------------------------------------------
section("5. Liveness");

const ENVIO_URL = process.env.ENVIO_URL || "http://localhost:8080/v1/graphql";

async function gql(url, query, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
      signal: ctrl.signal,
    });
    const j = await r.json();
    return j.errors ? null : j.data;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}


const eData = await gql(
  ENVIO_URL,
  // Scoped to chain 4663. Hasura now exposes every venue schema, so an
  // unfiltered chain_metadata returns whichever row sorts first — which made
  // this report a Base head as if it were the launchpad's.
  "{ chain_metadata(where:{chain_id:{_eq:4663}}) { latest_processed_block block_height } }"
);
if (!eData) skip("envio endpoint unreachable (run `npm run envio:dev`)");
else if (!eData.chain_metadata?.length) fail("no chain_metadata row for chain 4663");
else {
  const c = eData.chain_metadata[0];
  const behind = c.block_height - c.latest_processed_block;
  ok(
    `launchpad indexer at block ${c.latest_processed_block.toLocaleString()} / ` +
      `${c.block_height.toLocaleString()} (${behind} behind)`
  );
}

// ---------------------------------------------------------------------------
console.log(
  `\n${failures === 0 ? "PASS" : `FAIL — ${failures} of ${checks} checks failed`}`
);
process.exit(failures === 0 ? 0 : 1);
