# Deploying the indexer

The dashboard is on Vercel. This directory hosts everything else — the Envio
indexer, Postgres, Hasura, and the derived-analytics views — on one small
server, behind TLS, and points Vercel at it.

**Cost: about €7/month.** One Hetzner CX32 and a domain you already own.

---

## Why a server at all

Vercel cannot run this. The indexer is a stateful process that holds a
connection to the chain and writes continuously; serverless functions cannot.
Managed "just give us a GraphQL endpoint" services do not work either, because
the Smart money tab and the 5m/1h/6h/24h columns are Postgres materialized
views (`tools/sql/analytics.sql`) and need direct database access.

So: one box, five containers, one public port.

```
                    ┌─────────────────────────────────────────┐
  browser ──────────│ caddy :443        TLS, only /v1/graphql │
   (wss + queries)  ├─────────────────────────────────────────┤
                    │ hasura            GraphQL      internal │
  Vercel /api ──────│ postgres          the data     internal │
   (server-side)    │ indexer           envio        internal │
                    │ analytics         view refresh internal │
                    └─────────────────────────────────────────┘
```

Only Caddy publishes a port. Postgres and Hasura are unreachable from outside
the compose network.

---

## Before you start

- A domain you control, e.g. `indexer.yourdomain.com`
- A free HyperSync API token — <https://envio.dev/app/api-tokens>
- SSH key on your machine

### Sizing

The chain does ~330,000 swaps/day, which is **~410 MB/day, ~12 GB/month**.

| | |
|---|---|
| **CX32** — 4 vCPU / 8 GB / 80 GB, €6.80/mo | recommended; ~5 months before the disk needs help |
| CX22 — 2 vCPU / 4 GB / 40 GB, €3.79/mo | works, but tight, and full in ~2 months |

Attach a Hetzner volume when the disk gets tight (€0.044/GB/month, resizable
without downtime). Watch it with `df -h` — see *Keeping it alive* below.

---

## 1. Create the server

Hetzner Cloud → new project → **Add Server**:

- Location: closest to you
- Image: **Ubuntu 24.04**
- Type: **CX32**
- SSH key: add yours (do not use a password)

Note the IPv4 address.

## 2. Point DNS at it

Add an **A record**: `indexer` → `YOUR_SERVER_IP`.

Do this now and let it propagate. Caddy asks Let's Encrypt for a certificate
the first time it boots, and that fails if the name does not resolve yet.

```bash
dig +short indexer.yourdomain.com    # must print your server IP
```

## 3. Provision the box

From your laptop, in this repo:

```bash
ssh root@YOUR_SERVER_IP 'bash -s' < deploy/bootstrap.sh
```

Installs Docker, creates a `deploy` user, configures ufw (22/80/443 only),
turns off SSH password auth, adds 4 GB of swap, and enables unattended security
upgrades.

## 4. Configure and launch

```bash
ssh deploy@YOUR_SERVER_IP
git clone <your-repo-url> ~/launchpad
cd ~/launchpad/deploy
cp .env.example .env
```

Generate two secrets and put them in `.env` along with your domain, email, and
HyperSync token:

```bash
openssl rand -hex 32    # ENVIO_PG_PASSWORD
openssl rand -hex 32    # HASURA_GRAPHQL_ADMIN_SECRET
```

Then:

```bash
docker compose --env-file .env up -d --build
```

First build takes a few minutes. Watch it come up:

```bash
docker compose --env-file .env ps
docker compose --env-file .env logs -f indexer
```

## 5. Wait for the sync

A full sync from block 4,727,385 to chain head is **~25 million events**. Expect
a few hours. Progress:

```bash
docker compose --env-file .env exec postgres \
  psql -U postgres -d envio -c \
  'SELECT progress_block, source_block, events_processed FROM envio_chains;'
```

Caught up means `progress_block` ≈ `source_block`. Once there, confirm the
public endpoint answers:

```bash
curl -s https://indexer.yourdomain.com/v1/graphql \
  -H 'content-type: application/json' \
  -d '{"query":"{ GlobalStats { totalLaunches totalSwaps } }"}'
```

## 6. Point Vercel at it

In the Vercel project → **Settings → Environment Variables**:

| variable | value |
|---|---|
| `INDEXER_PROVIDER` | `envio` |
| `ENVIO_ENDPOINT` | `https://indexer.yourdomain.com/v1/graphql` |
| `LIVE_WS_ENDPOINT` | `wss://indexer.yourdomain.com/v1/graphql` |

Then **edit `vercel.json`** — replace both `indexer.example.com` placeholders in
the `Content-Security-Policy` header with your real host:

```
connect-src 'self' https://indexer.yourdomain.com wss://indexer.yourdomain.com;
```

This cannot be an environment variable: Vercel reads the CSP out of
`vercel.json` before the build runs. `tools/vercel-build.mjs` fails the build
if `LIVE_WS_ENDPOINT` names a host the CSP does not allow, so a mismatch is a
red deploy rather than a dashboard whose live feed silently never connects.

Commit, push, redeploy. The header should read `live` with a green dot.

Leave `LIVE_WS_ENDPOINT` unset to ship without the live feed — the dashboard
falls back to a 15s poll and everything else works.

---

## Security

Worth understanding before you expose this, because one of these is not obvious.

**Hasura is anonymously readable, by design.** The dashboard has no login, so
the browser reads through Hasura's `public` role. That is fine — this is public
chain data — but Envio tracks every table with *unlimited* select for that
role. Left alone, one request:

```graphql
{ Swap { id origin amountUSD transactionHash } }
```

returns 1.1 million rows, a ~1.4 GB response the server materializes first.
No auth, one request, box gone. Hasura CE has no rate limiting, so the row
limit on the permission is the control.

`deploy/harden-hasura.mjs` sets those limits and **runs automatically on every
start of the `analytics` container**, because an indexer schema reset re-tracks
the tables unlimited again. Audit it any time:

```bash
docker compose --env-file .env exec analytics node deploy/harden-hasura.mjs --check
```

**Caddy routes an allowlist, not a filter.** Only `/v1/graphql` reaches Hasura.
`/v1/metadata` (rewrites permissions), `/v2/query` (arbitrary SQL) and
`/console` all 404 at the edge. They also require the admin secret — this is
the second lock.

**The admin secret is never in the browser.** It lives in `.env` on the server
and in the compose network. The dashboard never sends it; Vercel's server-side
proxy does not need it either.

**`.env` is not in git.** Keep it that way. If it leaks, rotate both secrets and
`docker compose up -d` again.

---

## Keeping it alive

**Disk is the thing that will get you.** ~410 MB/day. Check monthly:

```bash
df -h /
docker compose --env-file .env exec postgres \
  psql -U postgres -d envio -c "SELECT pg_size_pretty(pg_database_size('envio'));"
```

When it passes ~80%, attach a Hetzner volume and move the Docker data
directory, or resize the server (Hetzner can grow a disk without rebuilding).

**Backups.** The database is fully reproducible by re-indexing the chain, so a
backup is a convenience, not a safety net — a restore costs hours of re-sync,
nothing more. A Hetzner snapshot (€0.012/GB/month) before any risky change is
enough. Do not bother with continuous backups for derived data.

**Updates.**

```bash
cd ~/launchpad && git pull
cd deploy && docker compose --env-file .env up -d --build
```

Handler or schema changes need a resync (`envio start -r`); config-only changes
do not.

**Logs** are capped at 10 MB × 3 per service in the compose file. Unrotated
logs fill a disk faster than the database does on a chain this busy.

---

## When something is wrong

| symptom | cause |
|---|---|
| `progress_block` stuck at `-1`, zero events, `invalid peer certificate: UnknownIssuer` in logs | Missing CA certificates in the indexer image. Fixed in `deploy/Dockerfile`; rebuild with `--build`. |
| Indexer waits forever, hasura `health: starting` | Healthcheck probe missing from the image. The Hasura image has `curl` and no `wget`. |
| Postgres restart-loops, *"There appears to be PostgreSQL data in /var/lib/postgresql/data (unused mount/volume)"* | Postgres 18 moved PGDATA into a subdirectory. The volume must mount `/var/lib/postgresql`, not `/var/lib/postgresql/data`. |
| Caddy will not get a certificate | DNS not resolving yet, or ports 80/443 blocked. `dig +short your.domain` and `ufw status`. |
| Dashboard loads, feed stuck on `reconnecting…` | CSP does not list the WebSocket host. See step 6. |
| Smart money tab empty | `analytics` container not running, or Goldsky selected. Check `docker compose logs analytics`. |
| Indexer boots then stalls with an auth error | `ENVIO_API_TOKEN` missing or invalid. |

---

## What was verified before you run this

The stack was brought up end-to-end locally: Postgres and Hasura reach healthy,
the indexer image builds and runs codegen, connects, creates all 34 tables and
indexes 53,399 events, and the analytics container applies the views, hardens
the permissions, and enters its refresh loop. The Caddyfile is validated by
`caddy validate`.

Three bugs were found by doing that rather than by reading it — the Postgres 18
mount path, the `wget` healthcheck, and the missing CA certificates. Each one
is a total failure that only appears at runtime, and each is fixed here.

Untested without a real domain: Let's Encrypt issuance and the public TLS path.
Everything behind it is confirmed working.
