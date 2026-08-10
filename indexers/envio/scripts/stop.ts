#!/usr/bin/env node
/**
 * Stop the running indexer — and nothing else.
 *
 * Deliberately NOT `envio stop`, which also **deletes the database** and tears
 * down Docker. That is `npm run clean`. This leaves Postgres, Hasura and every
 * indexed row untouched, so `npm run dev` resumes from the last checkpoint.
 *
 * A leftover indexer is the usual cause of:
 *   ERROR  Port 9898 is already in use
 * so this reports what it killed rather than exiting silently.
 */

import { execFileSync } from "node:child_process";

const PORT = process.env.ENVIO_INDEXER_PORT || "9898";

function sh(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

const byPort = sh("lsof", ["-ti", `:${PORT}`]).split("\n").filter(Boolean);
const byName = sh("pgrep", ["-f", "envio dev"]).split("\n").filter(Boolean);

const pids = [...new Set([...byPort, ...byName])].filter(
  (p) => p && Number(p) !== process.pid
);

if (pids.length === 0) {
  console.log(`No indexer running (port ${PORT} is free).`);
  process.exit(0);
}

for (const pid of pids) {
  const cmd = sh("ps", ["-o", "command=", "-p", pid]).slice(0, 80);
  process.stdout.write(`Stopping pid ${pid}  ${cmd}\n`);
  try {
    process.kill(Number(pid), "SIGTERM");
  } catch {
    /* already gone */
  }
}

// Give SIGTERM a moment, then insist.
await new Promise((r) => setTimeout(r, 2500));
for (const pid of pids) {
  try {
    process.kill(Number(pid), 0); // throws if gone
    process.kill(Number(pid), "SIGKILL");
    console.log(`  pid ${pid} did not exit on SIGTERM — sent SIGKILL`);
  } catch {
    /* exited cleanly */
  }
}

const still = sh("lsof", ["-ti", `:${PORT}`]).split("\n").filter(Boolean);
if (still.length) {
  console.error(`Port ${PORT} still held by ${still.join(", ")}`);
  process.exit(1);
}
console.log(`Stopped. Postgres, Hasura and indexed data left intact — 'npm run dev' resumes.`);
