# Launchpad dashboard

Light-mode UI for the Uniswap Launchpad subgraph on Robinhood Chain.
Style is plain (close to [v4.xyz](https://www.v4.xyz/)).

**Security model:** the browser never sees the Goldsky API token. All GraphQL
goes through `/api/graphql` (a Vercel function in prod, Vite middleware
locally). Both execute the *same* file: `api/_lib/graphql-proxy.ts` at the repo
root. There is deliberately no second copy inside this package.

## Local

Run from the repo root — this is an npm workspace, not a standalone package:

```bash
cp apps/dashboard/.env.example apps/dashboard/.env.local
```

Set `GOLDSKY_API_TOKEN` in that file, then:

```bash
npm run setup && npm run dashboard
```

Open http://127.0.0.1:5173

## Choosing the indexer

`INDEXER_PROVIDER` selects which indexer serves the dashboard:

| value | endpoint var | notes |
| --- | --- | --- |
| `goldsky` *(default)* | `GOLDSKY_API_TOKEN` | Public HTTPS. Works on Vercel with nothing else. |
| `envio` | `ENVIO_ENDPOINT` | Self-hosted. **Must be publicly reachable** from wherever the dashboard runs. |

The two indexers do **not** share a GraphQL dialect — Goldsky speaks The Graph's
(`launches(first:, orderBy:)`), Envio speaks Hasura's (`Launch(limit:,
order_by:{})`). So the dashboard sends an operation *name*, and
`api/_lib/operations.ts` holds both dialects plus a normaliser that reshapes
Envio's response into the one shape the UI consumes. Nothing in `App.tsx` knows
which indexer answered.

That also means the proxy is not an open GraphQL relay: only the 12 registered
operations run.

Check which one is live at any time:

```bash
curl -s https://YOUR_APP.vercel.app/api/health
```

```json
{ "ok": true, "provider": "goldsky", "endpointConfigured": true, "operations": 12 }
```

**If you pick `envio`, localhost will not work on Vercel.** The proxy detects
this and returns an explicit error rather than failing mysteriously at request
time. To use Envio in production, expose it publicly (Cloudflare Tunnel,
Tailscale Funnel, or a hosted deployment) and set `ENVIO_ENDPOINT` to that URL.

## Vercel

1. Import the Git repo in Vercel.

2. **Root Directory must be EMPTY** (the repo root). Do **not** set it to
   `apps/dashboard`.

   `vercel.json` and the `api/` functions live at the repo root, not inside
   this package. Pointing Root Directory at `apps/dashboard` fails the build
   with `No workspaces found: --workspace=apps/dashboard`, and even if it
   built, every `/api/*` route would 404 because the functions would sit
   outside the directory Vercel was given.

   `tools/vercel-build.mjs` checks this before building and prints the fix,
   rather than letting npm report a confusing workspace error.

3. Framework preset: leave as-is. `vercel.json` sets the build explicitly.

4. Add env vars (Production + Preview):

| Name | Required | Notes |
| --- | --- | --- |
| `INDEXER_PROVIDER` | no | `goldsky` (default) or `envio` |
| `GOLDSKY_API_TOKEN` | yes for goldsky | Goldsky API token (Bearer) |
| `GOLDSKY_ENDPOINT` | no | Defaults to `…/uniswap-launchpad-rh/2.0.0/gn`. **Not** `live` — that tag still points at 1.0.2, whose schema predates the auction fixes. |
| `ENVIO_ENDPOINT` | yes for envio | Public Hasura GraphQL URL. localhost cannot work from Vercel. |
| `ENVIO_ADMIN_SECRET` | no | If your Envio Hasura is protected |
| `ALLOWED_ORIGINS` | no | Leave empty (same-origin). |

5. Deploy. Confirm Functions lists `api/graphql` and `api/health`.

Check it afterwards:

```bash
curl -sS https://YOUR_APP.vercel.app/api/health
```

```json
{ "ok": true, "provider": "goldsky", "endpointConfigured": true, "operations": 12 }
```

If `/api/graphql` returns **404**, Root Directory is wrong (must be the repo
root). If it returns **503**, the message names the missing env var.

## What was hardened

- Token only in server env — wiped from any legacy `localStorage`
- Endpoint allowlisted to `https://api.goldsky.com/…`
- POST-only GraphQL proxy, 64KB body cap, 25s upstream timeout
- Mutations rejected
- Client Authorization headers are ignored (never forwarded)
- Security headers + CSP via `vercel.json`
- No production source maps
- Dev server binds `127.0.0.1` only

## Tabs

Overview · Launches · Creators · Auctions · Alpha · Settings (proxy health)
