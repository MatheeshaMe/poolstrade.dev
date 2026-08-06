/**
 * Server-only GraphQL proxy to Goldsky.
 * Used by Vercel /api/* and the Vite local middleware.
 */

import {
  OPERATION_NAMES,
  resolveOperation,
  type Provider,
} from "./operations.js";

const MAX_BODY_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 25_000;

const DEFAULT_ENDPOINT =
  "https://api.goldsky.com/api/public/project_cmkhx22ya8s0i01uv11ud2p56/subgraphs/uniswap-launchpad-rh/2.0.0/gn";
// Pinned to 2.0.0, not the `live` tag, on purpose: `live` still points at
// 1.0.2, whose schema predates the auction-accounting fix (netBidETH,
// clearingWord0, isTradeable). The new operations would fail against it.
// Move the tag with `goldsky subgraph tag create uniswap-launchpad-rh/2.0.0
// --tag live` once 2.0.0 is synced, then this can go back to `live`.

export type ProxyEnv = {
  provider: Provider;
  endpoint: string;
  token: string;
  allowedOrigins: string[];
  /** ws:// or wss:// GraphQL endpoint for live subscriptions; "" disables. */
  liveEndpoint: string;
};

export function readProxyEnv(
  env: Record<string, string | undefined> = process.env,
): ProxyEnv {
  // INDEXER_PROVIDER selects which indexer backs the dashboard.
  //
  // Default is goldsky, deliberately: it is a public HTTPS endpoint, so a
  // Vercel deployment works with nothing but a token. Envio is self-hosted, so
  // it only works from Vercel if ENVIO_ENDPOINT is a publicly reachable URL —
  // a localhost value would deploy fine and then fail at request time, which is
  // the worst possible outcome. Validated below rather than assumed.
  const provider: Provider =
    (env.INDEXER_PROVIDER || "goldsky").trim().toLowerCase() === "envio"
      ? "envio"
      : "goldsky";

  const endpoint =
    provider === "envio"
      ? (env.ENVIO_ENDPOINT || "").trim()
      : (env.GOLDSKY_ENDPOINT || DEFAULT_ENDPOINT).trim();

  const token =
    provider === "envio"
      ? (env.ENVIO_ADMIN_SECRET || "").trim() // optional; Hasura may be open
      : (env.GOLDSKY_API_TOKEN || "").trim();
  const allowedOrigins = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  // Live subscriptions are OPT-IN, and default off for a security reason worth
  // stating plainly: everything else the browser sends goes through this proxy,
  // which only runs names from the operation allowlist. A WebSocket to Hasura
  // does not — the browser holds a direct connection and can issue any query
  // the `public` role is permitted, which on the Envio container is every
  // tracked table. That is fine for a local or trusted-network deployment and
  // is NOT fine pointed at the open internet without a read-only role in front.
  // So it only turns on when someone sets the variable deliberately.
  const rawLive = (env.LIVE_WS_ENDPOINT || "").trim();
  const liveEndpoint = /^wss?:\/\//i.test(rawLive) ? rawLive : "";

  return { provider, endpoint, token, allowedOrigins, liveEndpoint };
}

/**
 * Header bag type, declared locally on purpose.
 *
 * `HeadersInit` is a DOM lib type. Vercel compiles `api/*.ts` with the Node
 * runtime, whose default libs do NOT include DOM — `Response` and `Headers`
 * come from Node's undici globals, but `HeadersInit` does not exist there and
 * the build fails with TS2304. This is the shape we actually pass.
 */
type HeaderBag = Record<string, string>;

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: HeaderBag,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function isAllowedOrigin(origin: string | null, allowed: string[]): boolean {
  if (allowed.length === 0) return true;
  if (!origin) return true;
  return allowed.includes(origin);
}

function looksLikeMutation(query: string): boolean {
  const stripped = query
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/#[^\n]*/g, " ");
  return /^\s*mutation\b/m.test(stripped) || /\bmutation\s*[({]/.test(stripped);
}

function corsHeaders(
  origin: string | null,
  allowed: string[],
): Record<string, string> {
  if (allowed.length === 0 || !origin || !allowed.includes(origin)) {
    return {};
  }
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

export async function handleGraphqlProxy(
  request: Request,
  env: ProxyEnv = readProxyEnv(),
): Promise<Response> {
  const origin = request.headers.get("Origin");

  if (request.method === "OPTIONS") {
    if (!isAllowedOrigin(origin, env.allowedOrigins)) {
      return new Response(null, { status: 403 });
    }
    return new Response(null, {
      status: 204,
      headers: corsHeaders(origin, env.allowedOrigins),
    });
  }

  if (request.method !== "POST") {
    return jsonResponse(
      405,
      { error: "Method not allowed" },
      {
        Allow: "POST, OPTIONS",
        ...corsHeaders(origin, env.allowedOrigins),
      },
    );
  }

  if (!isAllowedOrigin(origin, env.allowedOrigins)) {
    return jsonResponse(
      403,
      { error: "Origin not allowed" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  const cfg = describeConfig(env);
  if (!cfg.ok) {
    return jsonResponse(503, { error: cfg.error }, corsHeaders(origin, env.allowedOrigins));
  }

  const contentLength = Number(request.headers.get("Content-Length") || "0");
  if (contentLength > MAX_BODY_BYTES) {
    return jsonResponse(
      413,
      { error: "Request body too large" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(
      400,
      { error: "Unable to read body" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  if (raw.length > MAX_BODY_BYTES) {
    return jsonResponse(
      413,
      { error: "Request body too large" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return jsonResponse(
      400,
      { error: "Invalid JSON" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonResponse(
      400,
      { error: "Body must be a JSON object" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  const body = parsed as Record<string, unknown>;
  const query = body.query;
  const variables = body.variables;

  if (typeof query !== "string" || query.trim().length === 0) {
    return jsonResponse(
      400,
      { error: "Missing GraphQL query string" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  if (query.length > MAX_BODY_BYTES) {
    return jsonResponse(
      413,
      { error: "Query too large" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  if (looksLikeMutation(query)) {
    return jsonResponse(
      400,
      { error: "Mutations are not allowed" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  if (
    variables !== undefined &&
    (typeof variables !== "object" ||
      variables === null ||
      Array.isArray(variables))
  ) {
    return jsonResponse(
      400,
      { error: "variables must be a JSON object when provided" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  // The client sends an operation NAME, not GraphQL text. Anything else is
  // rejected: the proxy is not an open relay, and the two providers do not
  // share a dialect so the text has to be chosen here.
  const op = resolveOperation(query.trim(), env.provider);
  if (!op) {
    return jsonResponse(
      400,
      {
        error: `Unknown operation "${query.trim().slice(0, 60)}". Allowed: ${OPERATION_NAMES.join(", ")}`,
      },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  const upstreamBody = JSON.stringify({
    query: op.query,
    ...(variables !== undefined ? { variables } : {}),
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstream = await fetch(env.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(env.provider === "goldsky"
          ? { Authorization: `Bearer ${env.token}` }
          : env.token
            ? { "x-hasura-admin-secret": env.token }
            : {}),
      },
      body: upstreamBody,
      signal: controller.signal,
    });

    let text = await upstream.text();

    // Reshape Envio's response into the single shape the dashboard consumes,
    // so App.tsx never learns which indexer answered.
    if (upstream.ok && env.provider === "envio") {
      try {
        const j = JSON.parse(text);
        if (j && j.data) text = JSON.stringify({ ...j, data: op.normalize(j.data) });
      } catch {
        /* pass the upstream body through untouched */
      }
    }

    return new Response(text, {
      status: upstream.status,
      headers: {
        "Content-Type":
          upstream.headers.get("Content-Type") ||
          "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...corsHeaders(origin, env.allowedOrigins),
      },
    });
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    return jsonResponse(
      aborted ? 504 : 502,
      {
        error: aborted
          ? "Upstream subgraph timed out"
          : "Failed to reach subgraph",
      },
      corsHeaders(origin, env.allowedOrigins),
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Single place that decides whether the current provider config can serve. */
export function describeConfig(env: ProxyEnv): { ok: boolean; error?: string } {
  if (env.provider === "goldsky") {
    if (!env.token)
      return {
        ok: false,
        error:
          "Server misconfigured: GOLDSKY_API_TOKEN is not set. Add it in Vercel → Settings → Environment Variables.",
      };
    if (!/^https:\/\/api\.goldsky\.com\//.test(env.endpoint))
      return { ok: false, error: "Server misconfigured: GOLDSKY_ENDPOINT must be a Goldsky HTTPS URL." };
    return { ok: true };
  }
  if (!env.endpoint)
    return {
      ok: false,
      error:
        "Server misconfigured: INDEXER_PROVIDER=envio requires ENVIO_ENDPOINT (a publicly reachable Hasura GraphQL URL).",
    };
  if (!/^https?:\/\//.test(env.endpoint))
    return { ok: false, error: "Server misconfigured: ENVIO_ENDPOINT must be an http(s) URL." };
  if (/localhost|127\.0\.0\.1/.test(env.endpoint) && process.env.VERCEL)
    return {
      ok: false,
      error:
        "ENVIO_ENDPOINT points at localhost, which a Vercel deployment cannot reach. Expose Envio publicly (tunnel or hosted) or set INDEXER_PROVIDER=goldsky.",
    };
  return { ok: true };
}

export function healthPayload(env: ProxyEnv = readProxyEnv()) {
  const cfg = describeConfig(env);
  return {
    ok: cfg.ok,
    provider: env.provider,
    endpointConfigured: cfg.ok,
    error: cfg.error,
    operations: OPERATION_NAMES.length,
    service: "launchpad-dashboard",
    // Advertised to the browser so it can open a subscription. Empty unless
    // LIVE_WS_ENDPOINT is set — see readProxyEnv for why this is opt-in.
    liveEndpoint: env.liveEndpoint,
  };
}
