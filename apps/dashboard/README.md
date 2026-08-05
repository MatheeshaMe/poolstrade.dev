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

## Vercel## What was hardened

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
