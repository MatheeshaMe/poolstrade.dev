const PROXY_PATH = "/api/graphql";

export class GraphqlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphqlError";
  }
}

/** Wipe legacy client-side secrets from older dashboard builds. */
export function clearLegacyClientSecrets(): void {
  try {
    localStorage.removeItem("rh-launchpad-goldsky-token");
    localStorage.removeItem("rh-launchpad-goldsky-endpoint");
  } catch {
    /* private mode / blocked storage */
  }
}

export async function gql<T>(
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(PROXY_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      variables === undefined ? { query } : { query, variables },
    ),
    credentials: "same-origin",
  });

  let json: {
    data?: T;
    errors?: Array<{ message: string }>;
    error?: string;
  };

  try {
    json = (await res.json()) as typeof json;
  } catch {
    throw new GraphqlError(
      res.status === 401 || res.status === 403
        ? "Unauthorized"
        : `Bad response from /api/graphql (HTTP ${res.status})`,
    );
  }

  if (!res.ok) {
    throw new GraphqlError(
      json.error ||
        json.errors?.map((e) => e.message).join("; ") ||
        `HTTP ${res.status}`,
    );
  }

  if (json.errors?.length) {
    throw new GraphqlError(json.errors.map((e) => e.message).join("; "));
  }
  if (!json.data) {
    throw new GraphqlError("Empty GraphQL response");
  }
  return json.data;
}

export type ProxyHealth = {
  ok: boolean;
  endpointConfigured: boolean;
  /** Which indexer is serving: set by INDEXER_PROVIDER on the server. */
  provider?: "goldsky" | "envio";
  error?: string;
  /**
   * ws:// or wss:// endpoint for live subscriptions, or "" when the server did
   * not opt in via LIVE_WS_ENDPOINT. Empty means the dashboard stays on its
   * 15s poll — see readProxyEnv for why this is not on by default.
   */
  liveEndpoint?: string;
};

export async function fetchProxyHealth(): Promise<ProxyHealth> {
  const res = await fetch("/api/health", {
    method: "GET",
    credentials: "same-origin",
  });
  if (!res.ok) {
    return { ok: false, endpointConfigured: false };
  }
  return (await res.json()) as ProxyHealth;
}
