/**
 * Server-only GraphQL proxy to Goldsky.
 * The API token never leaves this process — browsers call /api/graphql only.
 */

const MAX_BODY_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 25_000;

const DEFAULT_ENDPOINT =
  "https://api.goldsky.com/api/private/project_cmkhx22ya8s0i01uv11ud2p56/subgraphs/uniswap-launchpad-rh/live/gn";

export type ProxyEnv = {
  endpoint: string;
  token: string;
  allowedOrigins: string[];
};

export function readProxyEnv(
  env: Record<string, string | undefined> = process.env,
): ProxyEnv {
  const endpoint = (env.GOLDSKY_ENDPOINT || DEFAULT_ENDPOINT).trim();
  const token = (env.GOLDSKY_API_TOKEN || "").trim();
  const allowedOrigins = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return { endpoint, token, allowedOrigins };
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: HeadersInit,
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
  if (!origin) return true; // same-origin navigations / server-to-server
  return allowed.includes(origin);
}

function looksLikeMutation(query: string): boolean {
  // Strip block comments and line comments, then look for a mutation op.
  const stripped = query
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/#[^\n]*/g, " ");
  return /^\s*mutation\b/m.test(stripped) || /\bmutation\s*[({]/.test(stripped);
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
    return jsonResponse(405, { error: "Method not allowed" }, {
      Allow: "POST, OPTIONS",
      ...corsHeaders(origin, env.allowedOrigins),
    });
  }

  if (!isAllowedOrigin(origin, env.allowedOrigins)) {
    return jsonResponse(403, { error: "Origin not allowed" }, corsHeaders(origin, env.allowedOrigins));
  }

  if (!env.token) {
    return jsonResponse(
      503,
      {
        error:
          "Server misconfigured: GOLDSKY_API_TOKEN is not set. Add it in Vercel env vars.",
      },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  if (!/^https:\/\/api\.goldsky\.com\//.test(env.endpoint)) {
    return jsonResponse(
      503,
      { error: "Server misconfigured: GOLDSKY_ENDPOINT must be a Goldsky HTTPS URL." },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  const contentLength = Number(request.headers.get("Content-Length") || "0");
  if (contentLength > MAX_BODY_BYTES) {
    return jsonResponse(413, { error: "Request body too large" }, corsHeaders(origin, env.allowedOrigins));
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Unable to read body" }, corsHeaders(origin, env.allowedOrigins));
  }

  if (raw.length > MAX_BODY_BYTES) {
    return jsonResponse(413, { error: "Request body too large" }, corsHeaders(origin, env.allowedOrigins));
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return jsonResponse(400, { error: "Invalid JSON" }, corsHeaders(origin, env.allowedOrigins));
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonResponse(400, { error: "Body must be a JSON object" }, corsHeaders(origin, env.allowedOrigins));
  }

  const body = parsed as Record<string, unknown>;
  const query = body.query;
  const variables = body.variables;

  if (typeof query !== "string" || query.trim().length === 0) {
    return jsonResponse(400, { error: "Missing GraphQL query string" }, corsHeaders(origin, env.allowedOrigins));
  }

  if (query.length > MAX_BODY_BYTES) {
    return jsonResponse(413, { error: "Query too large" }, corsHeaders(origin, env.allowedOrigins));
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
    (typeof variables !== "object" || variables === null || Array.isArray(variables))
  ) {
    return jsonResponse(
      400,
      { error: "variables must be a JSON object when provided" },
      corsHeaders(origin, env.allowedOrigins),
    );
  }

  // Forward only whitelisted fields — never echo client Authorization upstream.
  const upstreamBody = JSON.stringify({
    query,
    ...(variables !== undefined ? { variables } : {}),
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstream = await fetch(env.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.token}`,
        Accept: "application/json",
      },
      body: upstreamBody,
      signal: controller.signal,
    });

    const text = await upstream.text();

    // Pass through GraphQL JSON as-is; strip any accidental upstream auth headers.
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

function corsHeaders(
  origin: string | null,
  allowed: string[],
): Record<string, string> {
  // Same-origin SPA does not need CORS. If ALLOWED_ORIGINS is set, echo a match.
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
