# Launchpad dashboard

Light-mode UI for the Uniswap Launchpad subgraph on Robinhood Chain.
Style is plain (close to [v4.xyz](https://www.v4.xyz/)).

**Security model:** the browser never sees the Goldsky API token. All GraphQL
goes through `/api/graphql` (Vercel Edge in prod, Vite middleware locally).

## Local

```bash
cd dashboard
cp .env.example .env.local
# edit .env.local — set GOLDSKY_API_TOKEN=...
npm install
npm run dev
```

Open http://127.0.0.1:5173

## Vercel

1. Import the Git repo in Vercel.
2. Set **Root Directory** to `dashboard`.
3. Framework preset: Vite (auto).
4. Add env vars (Production + Preview):

| Name | Required | Notes |
| --- | --- | --- |
| `GOLDSKY_API_TOKEN` | yes | Goldsky API token (Bearer) |
| `GOLDSKY_ENDPOINT` | no | Defaults to `…/uniswap-launchpad-rh/live/gn` |
| `ALLOWED_ORIGINS` | no | Leave empty (same-origin). Only set if a separate domain calls the API. |

5. Deploy.

CLI alternative from `dashboard/`:

```bash
npx vercel
npx vercel env add GOLDSKY_API_TOKEN
npx vercel --prod
```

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
