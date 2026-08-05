#!/usr/bin/env node
/**
 * Vercel build entrypoint.
 *
 * Exists to turn one specific misconfiguration into a readable message.
 *
 * This repo must be built from the REPO ROOT, because the serverless functions
 * live in `/api` next to `vercel.json` — not inside the dashboard package. If
 * Vercel's "Root Directory" is set to `apps/dashboard`, two things break:
 *
 *   1. npm fails with `No workspaces found: --workspace=apps/dashboard`,
 *      because the current directory has no `workspaces` field.
 *   2. Even if the build were coaxed into succeeding, `/api/*` would 404 —
 *      the functions are outside the root Vercel was pointed at.
 *
 * Raw npm reports (1) and says nothing about (2), so this checks first.
 */

import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const need = ["api", "apps/dashboard/package.json", "vercel.json"];
const missing = need.filter((p) => !existsSync(p));

if (missing.length) {
  console.error(`
──────────────────────────────────────────────────────────────────────
 Building from the wrong directory.

 cwd: ${process.cwd()}
 missing here: ${missing.join(", ")}

 This project must build from the REPO ROOT. The serverless functions in
 /api sit next to vercel.json at the root — not inside the dashboard
 package — so a root of apps/dashboard both breaks this build and makes
 every /api/* route 404.

 Fix in Vercel → Settings → General → Root Directory:
     leave it EMPTY   (do not set it to apps/dashboard)

 Then redeploy with "Use existing Build Cache" unchecked.
──────────────────────────────────────────────────────────────────────
`);
  process.exit(1);
}

// --prefix rather than -w: it does not require npm to have resolved the
// workspace graph, so it still works if the root install was done oddly.
const r = spawnSync("npm", ["run", "build", "--prefix", "apps/dashboard"], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
process.exit(r.status ?? 1);
