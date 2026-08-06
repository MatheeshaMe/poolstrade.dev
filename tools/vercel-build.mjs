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

import { existsSync, readFileSync } from "node:fs";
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

/**
 * The live feed opens a WebSocket straight from the browser to Hasura, which
 * means the Content-Security-Policy has to name that origin. Vercel reads the
 * CSP out of vercel.json BEFORE this script runs, so it cannot be injected
 * here from an env var — it has to be committed, and it has to be right.
 *
 * Getting it wrong fails in the worst possible way: the deploy is green, the
 * dashboard loads, and the feed just sits on "reconnecting…" while the only
 * evidence is a CSP violation in a console nobody has open. So the mismatch is
 * turned into a failed build instead.
 */
if (process.env.LIVE_WS_ENDPOINT) {
  let wsOrigin;
  try {
    wsOrigin = new URL(process.env.LIVE_WS_ENDPOINT).origin; // ws://host:port
  } catch {
    console.error(
      `\n LIVE_WS_ENDPOINT is not a valid URL: ${process.env.LIVE_WS_ENDPOINT}\n`,
    );
    process.exit(1);
  }

  const host = new URL(process.env.LIVE_WS_ENDPOINT).host;
  const csp = JSON.parse(readFileSync("vercel.json", "utf8"))
    .headers?.flatMap((h) => h.headers)
    .find((h) => h.key === "Content-Security-Policy")?.value;

  if (!csp || !csp.includes(host)) {
    console.error(`
──────────────────────────────────────────────────────────────────────
 LIVE_WS_ENDPOINT is set, but vercel.json's CSP does not allow it.

 endpoint: ${process.env.LIVE_WS_ENDPOINT}
 host:     ${host}

 The browser opens this WebSocket directly, so connect-src must name it.
 Without it the deploy succeeds and the live feed silently never connects.

 Edit vercel.json -> Content-Security-Policy -> connect-src, replacing the
 indexer.example.com placeholders:

     connect-src 'self' https://${host} wss://${host};

 Then commit and redeploy. Leave LIVE_WS_ENDPOINT unset to ship without
 the live feed — the dashboard falls back to a 15s poll.
──────────────────────────────────────────────────────────────────────
`);
    process.exit(1);
  }
  console.log(`✓ CSP allows the live WebSocket origin (${host})`);
}

// --prefix rather than -w: it does not require npm to have resolved the
// workspace graph, so it still works if the root install was done oddly.
const r = spawnSync("npm", ["run", "build", "--prefix", "apps/dashboard"], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
process.exit(r.status ?? 1);
