/**
 * Minimal `graphql-transport-ws` client for Hasura subscriptions.
 *
 * Hand-rolled rather than pulling in graphql-ws + a client: the dashboard has
 * exactly one subscription and no other GraphQL runtime, so a dependency here
 * would be larger than the protocol it implements. The protocol surface used is
 * connection_init/connection_ack, subscribe, next/error/complete, ping/pong.
 *
 * Behaviour that matters:
 *  - Reconnects with exponential backoff and jitter, capped, so a Hasura
 *    restart does not turn into a reconnect storm from every open tab.
 *  - Stops reconnecting entirely while the tab is hidden, and reconnects on
 *    the way back — a background tab holding a socket open all night is the
 *    thing that gets a dashboard rate-limited.
 *  - Never throws into React; failures land on onStatus("error") and the UI
 *    falls back to polling.
 */

export type LiveStatus = "idle" | "connecting" | "open" | "error";

type Handlers<T> = {
  onData: (data: T) => void;
  onStatus: (status: LiveStatus, detail?: string) => void;
};

type Options = {
  url: string;
  query: string;
  variables?: Record<string, unknown>;
  adminSecret?: string;
};

const PROTOCOL = "graphql-transport-ws";
const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 1_000;

export function subscribe<T>(opts: Options, handlers: Handlers<T>): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let timer: number | undefined;
  const subId = Math.random().toString(36).slice(2);

  const clearTimer = () => {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  };

  const scheduleReconnect = () => {
    if (closed) return;
    clearTimer();
    // Retries pause while the tab is hidden — `onVisibility` below resumes
    // them the moment it comes back. The guard lives here rather than in
    // `connect` on purpose: a page opened in a BACKGROUND tab (restored
    // session, cmd-clicked link) must still make its first connection, or it
    // sits on "reconnecting…" forever and shows a frozen feed when you finally
    // switch to it.
    if (document.visibilityState === "hidden") return;
    // Full jitter: without it, every tab that dropped on the same Hasura
    // restart comes back at the same millisecond.
    const ceiling = Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
    const delay = Math.random() * ceiling;
    attempt += 1;
    timer = window.setTimeout(connect, delay);
  };

  function connect() {
    if (closed) return;
    handlers.onStatus("connecting");
    try {
      ws = new WebSocket(opts.url, PROTOCOL);
    } catch (err) {
      handlers.onStatus("error", err instanceof Error ? err.message : "socket failed");
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      ws?.send(
        JSON.stringify({
          type: "connection_init",
          payload: opts.adminSecret
            ? { headers: { "x-hasura-admin-secret": opts.adminSecret } }
            : {},
        }),
      );
    };

    ws.onmessage = (evt) => {
      let msg: any;
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }

      switch (msg.type) {
        case "connection_ack":
          attempt = 0;
          handlers.onStatus("open");
          ws?.send(
            JSON.stringify({
              id: subId,
              type: "subscribe",
              payload: { query: opts.query, variables: opts.variables ?? {} },
            }),
          );
          break;

        case "next":
          if (msg.id === subId && msg.payload?.data) {
            handlers.onData(msg.payload.data as T);
          }
          break;

        case "error":
          handlers.onStatus(
            "error",
            Array.isArray(msg.payload)
              ? msg.payload.map((e: any) => e?.message).filter(Boolean).join("; ")
              : "subscription error",
          );
          break;

        case "ping":
          ws?.send(JSON.stringify({ type: "pong" }));
          break;

        case "complete":
          if (msg.id === subId) scheduleReconnect();
          break;
      }
    };

    ws.onerror = () => {
      handlers.onStatus("error", "connection failed");
    };

    ws.onclose = () => {
      ws = null;
      if (!closed) {
        handlers.onStatus("idle");
        scheduleReconnect();
      }
    };
  }

  const onVisibility = () => {
    if (closed) return;
    if (document.visibilityState === "visible" && !ws) {
      attempt = 0;
      clearTimer();
      connect();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);

  connect();

  return () => {
    closed = true;
    clearTimer();
    document.removeEventListener("visibilitychange", onVisibility);
    if (ws) {
      try {
        ws.send(JSON.stringify({ id: subId, type: "complete" }));
      } catch {
        /* socket already gone */
      }
      ws.close();
      ws = null;
    }
    handlers.onStatus("idle");
  };
}

/**
 * The live tape. Ordered by timestamp so Hasura pushes a new result set on
 * every indexed swap; 25 rows is enough to fill the panel without making each
 * push expensive.
 */
export const LIVE_SWAPS = `subscription LiveSwaps {
  Swap(limit: 25, order_by: {timestamp: desc, logIndex: desc}) {
    id
    isBuy
    origin
    amountUSD
    amountETH
    priceUSD
    timestamp
    transactionHash
    token_id
    token { id symbol name }
  }
}`;
