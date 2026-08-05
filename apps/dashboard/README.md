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

## Vercel

1. Import the Git repo in Vercel.
2. Leave **Root Directory** as the **repo root**. `vercel.json` and the `api/`
   functions live there, and the build is driven through the workspace with
   `npm run build -w apps/dashboard`. Pointing it at `apps/dashboard` makes
   `/api/*` 404, because the functions are not inside this package.
3. Framework preset: leave as-is; `vercel.json` sets the build explicitly.
4. Add env vars (Production + Preview):

| Name | Required | Notes |
| --- | --- | --- |
| `GOLDSKY_API_TOKEN` | yes | Goldsky API token (Bearer) |
| `GOLDSKY_ENDPOINT` | no | Defaults to `…/uniswap-launchpad-rh/live/gn` |
| `ALLOWED_ORIGINS` | no | Leave empty (same-origin). |

5. Deploy. Confirm Functions shows `api/graphql` and `api/health` in the deployment.

Quick check after deploy:

```bash
curl -sS https://YOUR_APP.vercel.app/api/health
# → {"ok":true,"endpointConfigured":true,"service":"launchpad-dashboard"}
```

If `/api/graphql` returns **404**, Root Directory is wrong (must be the repo
root) or the function failed to build — check Deployment → Functions / Build
logs.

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
