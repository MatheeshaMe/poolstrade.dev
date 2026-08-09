import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AddressLink, type AddressKind } from "./components/AddressLink";
import {
  Badges,
  creatorBadges,
  tokenBadges,
  walletBadges,
  type BadgeSpec,
} from "./components/Badge";
import { Logo } from "./components/Logo";
import { Info } from "./components/Info";
import {
  buildRelations,
  buildFlow,
  buildFunders,
  type PeerRow,
  type Relation,
  type FlowRow,
  type Funder,
  type TokenEdge,
  type NativeEdge,
} from "./lib/relations";
import { useTheme } from "./lib/theme";
import { useDrawerSize } from "./lib/drawerSize";
import { matches } from "./lib/search";
import { subscribe, LIVE_SWAPS, type LiveStatus } from "./lib/live";
import {
  formatAge,
  formatDate,
  formatEth,
  formatInt,
  formatMultiple,
  formatTs,
  formatUsd,
  statusClass,
} from "./lib/format";
import { explorerAddress, explorerToken, explorerTx } from "./lib/explorer";
import {
  clearLegacyClientSecrets,
  fetchProxyHealth,
  gql,
  GraphqlError,
} from "./lib/graphql";
import {
  ALPHA_BUNDLE,
  CREATOR_DETAIL,
  CREATORS_BY_VOLUME,
  EARLIEST_CREATORS,
  EARLIEST_LAUNCHES,
  HEALTH,
  HOT_AUCTIONS,
  LAUNCH_DETAIL,
  OVERVIEW_LAUNCHES,
  SERIAL_CREATORS,
  TOKEN_WINDOWS,
  TOP_BY_VOLUME,
  TOP_MOVERS,
  WALLET_DETAIL,
  WALLET_PEERS,
  WALLET_FUNDING,
  WALLET_LEADERBOARD,
} from "./lib/queries";

type Tab =
  | "overview"
  | "launches"
  | "creators"
  | "auctions"
  | "alpha"
  | "wallets";
/** How many of a wallet's positions to look for company in. */
const PEER_SEED_TOKENS = 12;
/** Ceiling on peer rows pulled back before client-side ranking. */
const PEER_ROW_LIMIT = 600;

/** The three lenses on the Pulse table. */
type PulseMode = "movers" | "volume" | "new";
type CreatorSort = "launches" | "volume" | "earliest";

/**
 * The window every volume/price-change column is read against.
 *
 * This exists because of a real bug report: the dashboard showed TRASH at
 * $12.19M volume while DexScreener showed $36K, and the numbers looked broken.
 * They were not — ours was all-time cumulative, theirs was the 6H panel. Both
 * were right and the column was unlabelled. "all" is still available, but 24h
 * is the default because that is what people mean by "volume".
 */
type Window = "5m" | "1h" | "6h" | "24h" | "all";

const WINDOWS: Array<{ id: Window; label: string }> = [
  { id: "5m", label: "5m" },
  { id: "1h", label: "1h" },
  { id: "6h", label: "6h" },
  { id: "24h", label: "24h" },
  { id: "all", label: "All" },
];

type TokenWindow = {
  id: string;
  volume5m: string; txns5m: string;
  volume1h: string; txns1h: string; buys1h: string; sells1h: string; traders1h: string;
  volume6h: string; buyVolume6h: string; sellVolume6h: string;
  txns6h: string; buys6h: string; sells6h: string; traders6h: string;
  volume24h: string; buyVolume24h: string; sellVolume24h: string;
  txns24h: string; buys24h: string; sells24h: string; traders24h: string;
  priceLast: string | null;
  priceOpen5m: string | null;
  priceOpen1h: string | null;
  priceOpen6h: string | null;
  priceOpen24h: string | null;
  lastTradeAt: string | null;
};

type WalletPnl = {
  id: string;
  wallet: string;
  tokensTraded: string;
  swapCount: string;
  usdSpent: string;
  usdReceived: string;
  realizedPnlUSD: string;
  unrealizedPnlUSD: string;
  markUnrealizedPnlUSD: string;
  totalPnlUSD: string;
  openValueUSD: string;
  roi: string | null;
  winners: string;
  losers: string;
  winRate: string;
  bestTradePnlUSD: string;
  worstTradePnlUSD: string;
  basisComplete: boolean;
  liquidityCapped: boolean;
  firstTradeAt: string;
  lastTradeAt: string;
};

type WalletPosition = {
  id: string;
  token_id: string;
  symbol: string | null;
  name: string | null;
  swapCount: string;
  buyCount: string;
  sellCount: string;
  usdSpent: string;
  usdReceived: string;
  avgCostUSD: string;
  currentPriceUSD: string;
  holdings: string;
  markValueUSD: string;
  holdingsValueUSD: string;
  realizedPnlUSD: string;
  unrealizedPnlUSD: string;
  totalPnlUSD: string;
  roi: string | null;
  basisComplete: boolean;
  liquidityCapped: boolean;
  lastTradeAt: string;
};

type LiveSwap = {
  id: string;
  isBuy: boolean;
  origin: string;
  amountUSD: string;
  amountETH: string;
  priceUSD: string;
  timestamp: string;
  transactionHash: string;
  token_id: string;
  token: { id: string; symbol: string | null; name: string | null } | null;
};

type Global = {
  ethPriceUSD: string;
  totalLaunches: string;
  totalLaunchesLive: string;
  totalLaunchesAuctioning: string;
  totalAuctions: string;
  totalCreators: string;
  totalSwaps: string;
  totalVolumeUSD: string;
  totalVolumeETH: string;
};

type Meta = {
  block: { number: string; timestamp: string | null };
  hasIndexingErrors: boolean;
};

type CreatorBrief = {
  id: string;
  launchCount: string;
  liveLaunchCount: string;
  totalVolumeUSD: string;
  firstLaunchTimestamp?: string;
  lastLaunchTimestamp?: string;
};

type TokenBrief = {
  id: string;
  symbol: string | null;
  name: string | null;
  priceUSD: string;
  marketCapUSD: string;
  volumeUSD: string;
  priceMultiple?: string;
  uniqueTraders?: string;
  buyCount?: string;
  sellCount?: string;
  initialPriceUSD?: string;
  athPriceUSD?: string;
  firstSeenTimestamp?: string;
  creator?: CreatorBrief | null;
  launch?: {
    id?: string;
    status?: string;
    path?: string;
    createdAtTimestamp?: string;
    createdAtBlock?: string;
    creator?: CreatorBrief | null;
  } | null;
};

type LaunchRow = {
  id: string;
  status: string;
  path: string;
  createdAtBlock: string;
  createdAtTimestamp: string;
  hasTraded?: boolean;
  blocksToFirstSwap?: string | null;
  creator: CreatorBrief;
  token: TokenBrief;
  pool?: { id: string; volumeUSD?: string; initialLiquidityQuote?: string } | null;
  auction?: {
    id?: string;
    totalBidETH?: string;
    totalBidUSD?: string;
    bidCount?: string;
    uniqueBidders?: string;
    status?: string;
  } | null;
};

type AuctionRow = {
  id: string;
  status: string;
  clearingPrice: string;
  totalBidETH: string;
  totalBidUSD: string;
  bidCount: string;
  exitCount: string;
  uniqueBidders: string;
  lastBidAtTimestamp: string | null;
  token: TokenBrief | null;
  launch: {
    id?: string;
    createdAtTimestamp?: string;
    creator: CreatorBrief;
  } | null;
};

type AlphaData = {
  hotAuctions: AuctionRow[];
  graduated: LaunchRow[];
  failed: LaunchRow[];
  sniperFlow: Array<{
    isBuy: boolean;
    origin: string;
    amountUSD: string;
    amountETH: string;
    priceUSD: string;
    timestamp: string;
    token: { id?: string; symbol: string | null };
    launch: { id: string };
  }>;
};

type Inspector =
  | { kind: "creator"; id: string }
  | { kind: "token"; id: string }
  | { kind: "trader"; id: string }
  | null;

type CreatorDetail = {
  id: string;
  launchCount: string;
  liveLaunchCount: string;
  totalVolumeUSD: string;
  firstLaunchTimestamp: string;
  lastLaunchTimestamp: string;
  launches: LaunchRow[];
};

type LaunchDetail = {
  id: string;
  status: string;
  path: string;
  createdAtBlock: string;
  createdAtTimestamp: string;
  createdAtTx: string;
  strategy: string | null;
  positionRecipient: string | null;
  hasTraded: boolean;
  blocksToFirstSwap: string | null;
  liquidityActiveAtBlock: string | null;
  creator: CreatorBrief;
  token: TokenBrief & {
    decimals?: number | null;
    totalSupply?: string | null;
    description?: string | null;
    website?: string | null;
    athPriceUSD?: string;
  };
  pool: {
    id: string;
    fee: number;
    hooks: string;
    initialLiquidityQuote: string;
    initialLiquidityUSD: string;
    volumeUSD: string;
    liquidity: string;
  } | null;
  auction: {
    id: string;
    status: string;
    totalBidETH: string;
    totalBidUSD: string;
    bidCount: string;
    uniqueBidders: string;
    clearingPrice: string;
  } | null;
};

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "overview", label: "Pulse" },
  { id: "launches", label: "Launches" },
  { id: "creators", label: "Creators" },
  { id: "auctions", label: "Auctions" },
  { id: "alpha", label: "Alpha" },
  { id: "wallets", label: "Smart money" },
];

// --- window helpers --------------------------------------------------------

const nz = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function windowVolume(w: TokenWindow | undefined, win: Window, allTime: string) {
  if (win === "all") return allTime;
  if (!w) return "0";
  return {
    "5m": w.volume5m,
    "1h": w.volume1h,
    "6h": w.volume6h,
    "24h": w.volume24h,
  }[win];
}

function windowTxns(w: TokenWindow | undefined, win: Window): string | null {
  if (!w || win === "all") return null;
  return { "5m": w.txns5m, "1h": w.txns1h, "6h": w.txns6h, "24h": w.txns24h }[win];
}

/**
 * Percent change across the window. Returns null — rendered as "—" — rather
 * than a number whenever the open price is missing or zero, because a token
 * that did not trade in the window has no change, and 0 -> x is not "+∞%".
 */
function windowChange(w: TokenWindow | undefined, win: Window): number | null {
  if (!w || win === "all") return null;
  const open = nz(
    { "5m": w.priceOpen5m, "1h": w.priceOpen1h, "6h": w.priceOpen6h, "24h": w.priceOpen24h }[win],
  );
  const last = nz(w.priceLast);
  if (open <= 0 || last <= 0) return null;
  return (last / open - 1) * 100;
}

function DeltaCell({ pct }: { pct: number | null }) {
  if (pct === null) return <span className="delta flat">—</span>;
  const cls = pct > 0.01 ? "up" : pct < -0.01 ? "down" : "flat";
  const sign = pct > 0 ? "+" : "";
  return (
    <span className={`delta ${cls}`}>
      {sign}
      {Math.abs(pct) >= 1000 ? Math.round(pct).toLocaleString() : pct.toFixed(1)}%
    </span>
  );
}

/**
 * ROI reads as a percentage up to ~10x and as a multiple beyond it: "40354%"
 * is technically correct and completely unreadable, "403x" is the same fact.
 */
function formatRoi(roi: number | null): string {
  if (roi === null || !Number.isFinite(roi)) return "—";
  if (roi >= 10) return `${Math.round(roi).toLocaleString()}x`;
  return `${(roi * 100).toFixed(0)}%`;
}

function pnlClass(v: number): string {
  return v > 0 ? "pnl-pos" : v < 0 ? "pnl-neg" : "pnl-flat";
}

function signedUsd(v: string | number): string {
  const n = nz(v);
  const s = formatUsd(Math.abs(n));
  return n > 0 ? `+${s}` : n < 0 ? `-${s}` : s;
}

function WindowSeg({
  value,
  onChange,
}: {
  value: Window;
  onChange: (w: Window) => void;
}) {
  return (
    <div className="window-seg" role="group" aria-label="Time window">
      {WINDOWS.map((w) => (
        <button
          key={w.id}
          type="button"
          className={value === w.id ? "active" : ""}
          onClick={() => onChange(w.id)}
          aria-pressed={value === w.id}
        >
          {w.label}
        </button>
      ))}
    </div>
  );
}

function creatorOf(t: TokenBrief): CreatorBrief | null {
  return t.creator ?? t.launch?.creator ?? null;
}

function createdOf(t: TokenBrief): string | null {
  return t.launch?.createdAtTimestamp || t.firstSeenTimestamp || null;
}

function WhenCell({
  ts,
  nowSec,
  title,
}: {
  ts: string | number | null | undefined;
  nowSec: number;
  title?: string;
}) {
  if (!ts || Number(ts) === 0) return <span className="addr">—</span>;
  return (
    <div className="when" title={title || formatTs(ts)}>
      <span className="date">{formatDate(ts)}</span>
      <span className="age">{formatAge(ts, nowSec)} old</span>
    </div>
  );
}

export default function App() {
  const [tab, setTab] = useState<Tab>("overview");
  const [q, setQ] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [creatorSort, setCreatorSort] = useState<CreatorSort>("launches");
  const [pulse, setPulse] = useState<PulseMode>("movers");
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [proxyOk, setProxyOk] = useState<boolean | null>(null);
  const { theme, toggle: toggleTheme } = useTheme();

  const [win, setWin] = useState<Window>("24h");
  const [windows, setWindows] = useState<Record<string, TokenWindow>>({});
  const [analyticsUnavailable, setAnalyticsUnavailable] = useState(false);

  const [wallets, setWallets] = useState<WalletPnl[]>([]);
  const [walletSort, setWalletSort] =
    useState<"realized" | "total" | "roi">("realized");
  const [walletDetail, setWalletDetail] = useState<{
    wallet: WalletPnl | null;
    positions: WalletPosition[];
  } | null>(null);
  /** null = still loading or not applicable; [] = looked, found nobody. */
  const [walletRelations, setWalletRelations] = useState<Relation[] | null>(null);
  /** Funding receipts — a stronger claim than co-entry, kept separate. */
  const [walletFunders, setWalletFunders] = useState<Funder[] | null>(null);
  /** Rail lens: the raw stream, or the same window rolled up per token. */
  const [railView, setRailView] = useState<"feed" | "flow">("feed");

  const [liveSwaps, setLiveSwaps] = useState<LiveSwap[]>([]);
  const [liveStatus, setLiveStatus] = useState<LiveStatus>("idle");
  const [liveEndpoint, setLiveEndpoint] = useState<string>("");

  const [global, setGlobal] = useState<Global | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [launches, setLaunches] = useState<LaunchRow[]>([]);
  const [earliest, setEarliest] = useState<LaunchRow[]>([]);
  const [byVolume, setByVolume] = useState<TokenBrief[]>([]);
  const [movers, setMovers] = useState<TokenBrief[]>([]);
  const [auctions, setAuctions] = useState<AuctionRow[]>([]);
  const [creatorsByLaunches, setCreatorsByLaunches] = useState<CreatorBrief[]>([]);
  const [creatorsByVolume, setCreatorsByVolume] = useState<CreatorBrief[]>([]);
  const [creatorsEarliest, setCreatorsEarliest] = useState<CreatorBrief[]>([]);
  const [alpha, setAlpha] = useState<AlphaData | null>(null);

  const [inspector, setInspector] = useState<Inspector>(null);
  const [creatorDetail, setCreatorDetail] = useState<CreatorDetail | null>(null);
  const [launchDetail, setLaunchDetail] = useState<LaunchDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const inspect = useCallback((address: string, kind: AddressKind) => {
    if (kind === "creator" || kind === "trader") {
      setInspector({ kind, id: address.toLowerCase() });
    } else if (kind === "token") {
      setInspector({ kind: "token", id: address.toLowerCase() });
    } else {
      setInspector({ kind: "trader", id: address.toLowerCase() });
    }
  }, []);

  const closeInspector = () => {
    setInspector(null);
    setCreatorDetail(null);
    setLaunchDetail(null);
    setDetailError(null);
  };

  useEffect(() => {
    if (!inspector) return;
    let cancelled = false;
    (async () => {
      setDetailLoading(true);
      setDetailError(null);
      setCreatorDetail(null);
      setLaunchDetail(null);
      try {
        if (inspector.kind === "creator" || inspector.kind === "trader") {
          const data = await gql<{ creator: CreatorDetail | null }>(CREATOR_DETAIL, {
            id: inspector.id,
          });
          if (!cancelled) {
            if (data.creator) setCreatorDetail(data.creator);
            else if (inspector.kind === "trader") {
              setDetailError("Not indexed as a creator — may be a trader/EOA only.");
            } else {
              setDetailError("Creator not found in subgraph.");
            }
          }
        } else {
          const data = await gql<{ launch: LaunchDetail | null }>(LAUNCH_DETAIL, {
            id: inspector.id,
          });
          if (!cancelled) {
            if (data.launch) setLaunchDetail(data.launch);
            else setDetailError("Token/launch not found in subgraph.");
          }
        }
      } catch (e) {
        if (!cancelled) {
          setDetailError(e instanceof Error ? e.message : "Failed to load details");
        }
      } finally {
        if (!cancelled) setDetailLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [inspector]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const health = await gql<{ global: Global | null; _meta: Meta }>(HEALTH);
      setGlobal(health.global);
      setMeta(health._meta);

      const [ov, early, vol, mov, hot, ser, byVol, earliestC, ab] = await Promise.all([
        gql<{ launches: LaunchRow[] }>(OVERVIEW_LAUNCHES),
        gql<{ launches: LaunchRow[] }>(EARLIEST_LAUNCHES),
        gql<{ tokens: TokenBrief[] }>(TOP_BY_VOLUME),
        gql<{ tokens: TokenBrief[] }>(TOP_MOVERS),
        gql<{ auctions: AuctionRow[] }>(HOT_AUCTIONS),
        gql<{ creators: CreatorBrief[] }>(SERIAL_CREATORS),
        gql<{ creators: CreatorBrief[] }>(CREATORS_BY_VOLUME),
        gql<{ creators: CreatorBrief[] }>(EARLIEST_CREATORS),
        gql<AlphaData>(ALPHA_BUNDLE),
      ]);

      setLaunches(ov.launches);
      setEarliest(early.launches);
      setByVolume(vol.tokens);
      setMovers(mov.tokens);
      setAuctions(hot.auctions);
      setCreatorsByLaunches(ser.creators);
      setCreatorsByVolume(byVol.creators);
      setCreatorsEarliest(earliestC.creators);
      setAlpha(ab);

      // Derived analytics live in Postgres views, not the indexer, so they are
      // fetched separately and are allowed to fail without taking the page
      // down — some operations legitimately have no rows yet.
      try {
        const [tw, wl] = await Promise.all([
          gql<{ windows: TokenWindow[]; unavailable?: boolean }>(TOKEN_WINDOWS, {
            limit: 200,
            orderBy: { volume24h: "desc" },
          }),
          gql<{ wallets: WalletPnl[]; unavailable?: boolean }>(WALLET_LEADERBOARD, {
            limit: 100,
            minSpent: 250,
            orderBy: { realizedPnlUSD: "desc" },
          }),
        ]);
        setAnalyticsUnavailable(Boolean(tw.unavailable || wl.unavailable));
        setWindows(
          Object.fromEntries((tw.windows ?? []).map((w) => [w.id, w])),
        );
        setWallets(wl.wallets ?? []);
      } catch {
        setAnalyticsUnavailable(true);
      }
    } catch (e) {
      setError(
        e instanceof GraphqlError || e instanceof Error
          ? e.message
          : "Request failed",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    clearLegacyClientSecrets();
  }, []);

  useEffect(() => {
    void refresh();
    const id = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    const id = window.setInterval(
      () => setNowSec(Math.floor(Date.now() / 1000)),
      30_000,
    );
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const h = await fetchProxyHealth();
        setProxyOk(h.ok && h.endpointConfigured);
        setLiveEndpoint(typeof h.liveEndpoint === "string" ? h.liveEndpoint : "");
      } catch {
        setProxyOk(false);
      }
    })();
  }, []);

  // Live tape. Only opens when the server advertised a WebSocket endpoint
  // (LIVE_WS_ENDPOINT); otherwise the 15s poll above remains the only refresh
  // and the header shows "polling" rather than pretending to be live.
  useEffect(() => {
    if (!liveEndpoint) return;
    const stop = subscribe<{ Swap: LiveSwap[] }>(
      { url: liveEndpoint, query: LIVE_SWAPS },
      {
        onStatus: (s) => setLiveStatus(s),
        onData: (data) => {
          const incoming = data.Swap ?? [];
          // Dedupe against `prev` rather than an external Set. The updater has
          // to be PURE: React invokes it more than once (twice under
          // StrictMode, and freely when re-rendering), so an updater that
          // recorded seen ids in a ref filtered every row as already-seen on
          // the second pass and returned the empty previous state — a feed
          // that connected successfully and then rendered nothing.
          // Bounding to 60 rows also bounds this Set, so nothing grows
          // unboundedly on a tab left open overnight.
          setLiveSwaps((prev) => {
            const have = new Set(prev.map((s) => s.id));
            const fresh = incoming.filter((s) => !have.has(s.id));
            if (fresh.length === 0) return prev;
            return [...fresh, ...prev].slice(0, 60);
          });
        },
      },
    );
    return stop;
  }, [liveEndpoint]);

  // Re-sort the leaderboard server-side: the view has 43k wallets and the
  // client only ever holds the top 100, so sorting locally would reorder the
  // wrong hundred.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const orderBy =
        walletSort === "realized"
          ? { realizedPnlUSD: "desc" }
          : walletSort === "total"
            ? { totalPnlUSD: "desc" }
            : { roi: "desc_nulls_last" };
      try {
        const d = await gql<{ wallets: WalletPnl[]; unavailable?: boolean }>(
          WALLET_LEADERBOARD,
          { limit: 100, minSpent: walletSort === "roi" ? 1000 : 250, orderBy },
        );
        if (!cancelled && !d.unavailable) setWallets(d.wallets ?? []);
      } catch {
        /* leaderboard keeps its previous contents */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [walletSort]);

  // Wallet drill-down, opened from the leaderboard or any trader address.
  useEffect(() => {
    if (!inspector || inspector.kind !== "trader") {
      setWalletDetail(null);
      setWalletRelations(null);
      setWalletFunders(null);
      return;
    }
    setWalletRelations(null);
    setWalletFunders(null);
    let cancelled = false;
    void (async () => {
      try {
        const d = await gql<{
          wallet: WalletPnl | null;
          positions: WalletPosition[];
          unavailable?: boolean;
        }>(WALLET_DETAIL, { wallet: inspector.id });
        if (cancelled || d.unavailable) return;
        const positions = d.positions ?? [];
        setWalletDetail({ wallet: d.wallet, positions });

        // Second hop, for the relationship graph. It reuses the token ids we
        // just got rather than fanning out per token, and it is deliberately
        // not awaited alongside the first call — the PnL panel should paint
        // immediately and the relations fill in under it.
        if (positions.length === 0) {
          setWalletRelations([]);
          return;
        }
        // Funding is independent of the peer search and far cheaper, so it is
        // fired alongside rather than after it.
        void (async () => {
          try {
            const f = await gql<{
              tokenEdges: TokenEdge[];
              nativeEdges: NativeEdge[];
              unavailable?: boolean;
            }>(WALLET_FUNDING, { wallet: inspector.id, limit: 100 });
            if (cancelled) return;
            setWalletFunders(
              f.unavailable
                ? []
                : buildFunders(f.tokenEdges ?? [], f.nativeEdges ?? []),
            );
          } catch {
            if (!cancelled) setWalletFunders([]);
          }
        })();

        const seed = positions.slice(0, PEER_SEED_TOKENS);
        try {
          const p = await gql<{ peers: PeerRow[]; unavailable?: boolean }>(
            WALLET_PEERS,
            {
              tokens: seed.map((t) => t.token_id),
              wallet: inspector.id,
              limit: PEER_ROW_LIMIT,
            },
          );
          if (cancelled) return;
          setWalletRelations(
            p.unavailable ? [] : buildRelations(seed, p.peers ?? []),
          );
        } catch {
          if (!cancelled) setWalletRelations([]);
        }
      } catch {
        if (!cancelled) setWalletDetail(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [inspector]);

  /**
   * The same window the tape is showing, rolled up per token. Derived rather
   * than fetched: the feed is already in memory, so "what is being bought
   * right now" costs one pass over sixty rows instead of another query.
   */
  const liveFlow = useMemo(() => buildFlow(liveSwaps).slice(0, 14), [liveSwaps]);

  /**
   * Search, applied everywhere.
   *
   * Previously `q` fed exactly one list — the Launches tab — while the input
   * rendered on all six, so on Overview it did nothing. Every collection now
   * runs through the same matcher in lib/search.ts.
   */
  const filteredLaunches = useMemo(
    () =>
      launches.filter((l) =>
        matches(q, [l.id, l.status, l.path, l.token.symbol, l.token.name, l.creator.id]),
      ),
    [launches, q],
  );

  const filteredByVolume = useMemo(
    () =>
      byVolume.filter((t) =>
        matches(q, [t.id, t.symbol, t.name, creatorOf(t)?.id]),
      ),
    [byVolume, q],
  );

  const filteredMovers = useMemo(
    () =>
      movers.filter((t) => matches(q, [t.id, t.symbol, t.name, creatorOf(t)?.id])),
    [movers, q],
  );

  const filteredAuctions = useMemo(
    () =>
      auctions.filter((a) =>
        matches(q, [
          a.id,
          a.status,
          a.token?.id,
          a.token?.symbol,
          a.token?.name,
          a.launch?.creator?.id,
        ]),
      ),
    [auctions, q],
  );

  const filteredWallets = useMemo(
    () => wallets.filter((w) => matches(q, [w.wallet])),
    [wallets, q],
  );

  const filterCreators = useCallback(
    (rows: CreatorBrief[]) => rows.filter((c) => matches(q, [c.id])),
    [q],
  );

  const filteredAlpha = useMemo(() => {
    if (!alpha) return null;
    if (!q.trim()) return alpha;
    return {
      hotAuctions: alpha.hotAuctions.filter((a) =>
        matches(q, [a.id, a.token?.id, a.token?.symbol, a.launch?.creator?.id]),
      ),
      graduated: alpha.graduated.filter((l) =>
        matches(q, [l.id, l.token.symbol, l.token.name, l.creator?.id]),
      ),
      failed: alpha.failed.filter((l) =>
        matches(q, [l.id, l.token.symbol, l.token.name, l.creator?.id]),
      ),
      sniperFlow: alpha.sniperFlow.filter((s) =>
        matches(q, [s.origin, s.token?.id, s.token?.symbol]),
      ),
    };
  }, [alpha, q]);

  /** Total rows the current query matches, shown next to the input. */
  const hitCount = useMemo(() => {
    if (!q.trim()) return null;
    return (
      filteredLaunches.length +
      filteredByVolume.length +
      filteredMovers.length +
      filteredAuctions.length +
      filteredWallets.length
    );
  }, [
    q,
    filteredLaunches,
    filteredByVolume,
    filteredMovers,
    filteredAuctions,
    filteredWallets,
  ]);

  /** Wallet PnL keyed by address, so any trader chip can carry its badges. */
  const walletIndex = useMemo(() => {
    const m: Record<string, WalletPnl> = {};
    for (const w of wallets) m[w.wallet.toLowerCase()] = w;
    return m;
  }, [wallets]);

  const badgesForTrader = useCallback(
    (addr: string): BadgeSpec[] => {
      const w = walletIndex[addr.toLowerCase()];
      return w ? walletBadges(w) : [];
    },
    [walletIndex],
  );

  const statusBars = useMemo(() => {
    const g = global;
    if (!g) return [];
    const total = Number(g.totalLaunches) || 1;
    return [
      { label: "Live", value: Number(g.totalLaunchesLive), detail: "tradeable pools" },
      {
        label: "Auctioning",
        value: Number(g.totalLaunchesAuctioning),
        detail: "price discovery",
      },
      {
        label: "Other",
        value: Math.max(
          0,
          Number(g.totalLaunches) -
            Number(g.totalLaunchesLive) -
            Number(g.totalLaunchesAuctioning),
        ),
        detail: "created / split / failed",
      },
    ].map((row) => ({ ...row, pct: Math.min(100, (row.value / total) * 100) }));
  }, [global]);

  const creatorGraph = useMemo(() => {
    const rows = filterCreators(
      creatorSort === "launches"
        ? creatorsByLaunches
        : creatorSort === "volume"
          ? creatorsByVolume
          : creatorsEarliest,
    );
    const metric = (c: CreatorBrief) =>
      creatorSort === "volume" ? Number(c.totalVolumeUSD) : Number(c.launchCount);
    const max = Math.max(1, ...rows.slice(0, 15).map(metric));
    return rows.slice(0, 15).map((c, i) => ({
      ...c,
      rank: i + 1,
      pct: (metric(c) / max) * 100,
      metricLabel:
        creatorSort === "volume"
          ? formatUsd(c.totalVolumeUSD)
          : creatorSort === "earliest"
            ? `first ${formatTs(c.firstLaunchTimestamp)}`
            : `${formatInt(c.launchCount)} launches`,
    }));
  }, [
    creatorSort,
    creatorsByLaunches,
    creatorsByVolume,
    creatorsEarliest,
    filterCreators,
  ]);

  return (
    <div className="app">
      {/* Terminal chrome. One sticky row carries identity, navigation, search
          and the state of the chain — the four things that must never move or
          require a scroll to reach. Everything that used to live here as prose
          (the tagline, the "click any address" hint, "healthy", "proxy ok") is
          gone: a status line that always says OK trains you to stop reading it,
          so this one only speaks up when something is wrong. */}
      <header className="chrome">
        <div className="chrome-in">
          <div className="mark" title="poolstrade — see the truth behind every launch">
            <Logo size={19} />
            <span className="wordmark">poolstrade</span>
          </div>

          <nav className="tabs">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                className={tab === t.id ? "active" : ""}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </nav>

          <div className="chrome-right">
            <div className="search-wrap">
              <input
                className="search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Token, creator, wallet, 0x…"
                aria-label="Search"
              />
              {hitCount !== null && (
                <span className={`search-hits ${hitCount === 0 ? "none" : ""}`}>
                  {hitCount}
                </span>
              )}
            </div>

            {meta && (
              <div
                className="tick"
                title={`Block ${formatInt(meta.block.number)} · ETH ${formatUsd(
                  global?.ethPriceUSD ?? "0",
                )}${loading ? " · refreshing" : ""}`}
              >
                <span
                  className={`live-dot ${
                    liveStatus === "open"
                      ? "on"
                      : liveStatus === "error"
                        ? "err"
                        : ""
                  }`}
                />
                <span className="tick-block">{formatInt(meta.block.number)}</span>
                <span className="tick-eth">
                  {formatUsd(global?.ethPriceUSD ?? "0")}
                </span>
              </div>
            )}

            {(meta?.hasIndexingErrors || proxyOk === false) && (
              <span className="tick-warn" title="Indexing or proxy problem">
                degraded
              </span>
            )}

            <button
              type="button"
              className="icon-btn"
              onClick={toggleTheme}
              title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
              aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            >
              {theme === "dark" ? "☀" : "☾"}
            </button>
          </div>
        </div>
      </header>

      <div className="shell">
        <main className="main">
      {proxyOk === false && (
        <div className="error">
          Server proxy is not configured. Set <code>ENVIO_ENDPOINT</code> in
          Vercel env (or <code>dashboard/.env.local</code> for local dev) and
          redeploy. The token must never be pasted into the browser.
        </div>
      )}

      {error && <div className="error">{error}</div>}

      {tab === "overview" && (
        <>
          {/* The vitals, as an instrument strip rather than three cards and
              three bars. Same five numbers, a fifth of the height, and no
              longer the loudest thing on a page whose job is the table below. */}
          <div className="vitals">
            <div className="vital">
              <label>Launches</label>
              <strong>{formatInt(global?.totalLaunches)}</strong>
              <span>{formatInt(global?.totalCreators)} creators</span>
            </div>
            <div className="vital">
              <label>Volume</label>
              <strong>{formatUsd(global?.totalVolumeUSD)}</strong>
              <span>{formatEth(global?.totalVolumeETH)}</span>
            </div>
            <div className="vital">
              <label>Swaps</label>
              <strong>{formatInt(global?.totalSwaps)}</strong>
              <span>{formatInt(global?.totalAuctions)} auctions</span>
            </div>
            {statusBars.map((row) => (
              <div className="vital" key={row.label}>
                <label>{row.label}</label>
                <strong>{formatInt(row.value)}</strong>
                <span>{row.detail}</span>
              </div>
            ))}
            {/* The proportion the three bars used to spell out, as one 3px
                rule: live / auctioning / everything else. */}
            <div
              className="vital-bar"
              aria-hidden="true"
              style={{
                gridTemplateColumns: statusBars
                  .map((r) => `${Math.max(r.pct, 0.5)}fr`)
                  .join(" "),
              }}
            >
              {statusBars.map((r) => (
                <i key={r.label} className={`vb-${r.label.toLowerCase()}`} />
              ))}
            </div>
          </div>

          {/* The rail's stand-in below 1180px — see the media query in the CSS. */}
          {liveEndpoint && (
            <section className="panel tape-inline">
              <div className="panel-head">
                <h2>
                  <span
                    className={`live-dot ${liveStatus === "open" ? "on" : ""}`}
                  />
                  Live swaps
                </h2>
                <span className="panel-meta">{liveSwaps.length}</span>
              </div>
              <LiveTape
                rows={liveSwaps}
                nowSec={nowSec}
                onInspect={inspect}
                badgesForTrader={badgesForTrader}
              />
            </section>
          )}

          {/* One table, three lenses. Two side-by-side tables of ten rows each
              gave the eye nowhere to land and repeated most of the same tokens
              anyway — this is the page's single focal point. */}
          <section className="panel focal">
            <div className="panel-head">
              <div className="seg">
                {(
                  [
                    ["movers", "Movers"],
                    ["volume", "Volume"],
                    ["new", "New"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={pulse === id ? "active" : ""}
                    onClick={() => setPulse(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {pulse === "new" ? (
                <span className="panel-meta">newest first</span>
              ) : (
                <WindowSeg value={win} onChange={setWin} />
              )}
            </div>
            {pulse === "new" ? (
              <LaunchTable
                rows={filteredLaunches.slice(0, 14)}
                loading={loading}
                onInspect={inspect}
                nowSec={nowSec}
              />
            ) : (
              <TokenTable
                rows={(pulse === "movers" ? filteredMovers : filteredByVolume).slice(
                  0,
                  14,
                )}
                showMultiple={pulse === "movers"}
                onInspect={inspect}
                nowSec={nowSec}
                win={win}
                windows={windows}
              />
            )}
          </section>
        </>
      )}

      {tab === "launches" && (
        <section className="panel">
          <div className="panel-head">
            <h2>Recent launches</h2>
            <span className="panel-meta">{filteredLaunches.length} rows</span>
          </div>
          <LaunchTable
            rows={filteredLaunches}
            loading={loading}
            onInspect={inspect}
            nowSec={nowSec}
          />
        </section>
      )}

      {tab === "creators" && (
        <section className="panel">
          <div className="panel-head">
            <h2>
              Creators
              <Info>
                Creator is the <code>tx.from</code> of the launch transaction,
                not <code>token.creator()</code> — that returns the launcher
                contract. Click any address for everything they shipped.
              </Info>
            </h2>
            <div className="seg">
              {(
                [
                  ["launches", "Most launches"],
                  ["volume", "Most volume"],
                  ["earliest", "First ever"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={creatorSort === id ? "active" : ""}
                  onClick={() => setCreatorSort(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <CreatorGraph rows={creatorGraph} onInspect={inspect} tall />

          <div className="section-gap">
            <div className="panel-head">
              <h2>First tokens ever launched</h2>
              <span className="panel-meta">by createdAtBlock asc</span>
            </div>
            <LaunchTable
              rows={earliest.filter((l) =>
                matches(q, [l.id, l.token.symbol, l.token.name, l.creator.id]),
              )}
              loading={loading}
              onInspect={inspect}
              nowSec={nowSec}
            />
          </div>
        </section>
      )}

      {tab === "auctions" && (
        <section className="panel">
          <div className="panel-head">
            <h2>Running auctions</h2>
            <span className="panel-meta">sorted by bid USD</span>
          </div>
          {filteredAuctions.length === 0 ? (
            <div className="empty">
              {loading ? "Loading…" : q.trim() ? "No auctions match." : "No running auctions yet."}
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Token</th>
                    <th>Contract</th>
                    <th className="right">Bid USD</th>
                    <th className="right">Bids</th>
                    <th className="right">Bidders</th>
                    <th>Creator</th>
                    <th>Created</th>
                    <th>Last bid</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredAuctions.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <div className="token">
                          <span className="sym">{a.token?.symbol || "—"}</span>
                          <span className="name">{a.token?.name}</span>
                        </div>
                      </td>
                      <td>
                        <AddressLink
                          address={a.token?.id || a.launch?.id || ""}
                          kind="token"
                          onInspect={inspect}
                        />
                      </td>
                      <td className="num right">{formatUsd(a.totalBidUSD)}</td>
                      <td className="num right">{formatInt(a.bidCount)}</td>
                      <td className="num right">{formatInt(a.uniqueBidders)}</td>
                      <td>
                        <AddressLink
                          address={a.launch?.creator.id || ""}
                          kind="creator"
                          onInspect={inspect}
                        />
                      </td>
                      <td>
                        <WhenCell ts={a.launch?.createdAtTimestamp} nowSec={nowSec} />
                      </td>
                      <td className="num">{formatTs(a.lastBidAtTimestamp)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Three peers, three panels. The old "Alpha signals" wrapper was a
          heading that named the tab you were already standing on, and it made
          the three real signals read as its subordinates. */}
      {tab === "alpha" && (
        <>
          <div className="grid-2">
            <section className="panel">
              <div className="panel-head">
                <h2>Hot auctions</h2>
              </div>
              <AlphaAuctionList
                rows={filteredAlpha?.hotAuctions ?? []}
                onInspect={inspect}
                nowSec={nowSec}
              />
            </section>
            <section className="panel">
              <div className="panel-head">
                <h2>Just graduated</h2>
              </div>
              <AlphaGradList
                rows={filteredAlpha?.graduated ?? []}
                onInspect={inspect}
                nowSec={nowSec}
              />
            </section>
          </div>
          <section className="panel">
            <div className="panel-head">
              <h2>Recent swap tape</h2>
            </div>
            <SwapTape
              rows={filteredAlpha?.sniperFlow ?? []}
              onInspect={inspect}
              nowSec={nowSec}
            />
          </section>
        </>
      )}

      {tab === "wallets" && (
        <section className="panel">
          <div className="panel-head">
            <h2>
              Smart money
              <Info>
                <strong>Realized</strong> is money that moved: proceeds minus the
                weighted-average cost of units sold. <strong>Unrealized</strong>{" "}
                marks the open bag to market but caps it at the token's 24h
                volume. Wallets badged <code>no basis</code> received tokens
                outside indexed pools.
              </Info>
            </h2>
            <div className="seg">
              {(
                [
                  ["realized", "Realized PnL"],
                  ["total", "Total PnL"],
                  ["roi", "ROI"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={walletSort === id ? "active" : ""}
                  onClick={() => setWalletSort(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {analyticsUnavailable && (
            <div className="note">
              Wallet PnL needs the self-hosted Envio indexer. Set{" "}
              <code>INDEXER_PROVIDER=envio</code> and run{" "}
              <code>node tools/analytics.mjs apply</code>.
            </div>
          )}

          <WalletTable
            rows={filteredWallets}
            nowSec={nowSec}
            onInspect={inspect}
          />
        </section>
      )}

        </main>

        {/* The live tape is the product's pulse, so it is chrome, not content:
            it sits in a rail that survives every tab change instead of being a
            block on one page that you scroll away from. Below 1180px there is
            no room for a rail, so Pulse renders it inline instead (CSS decides
            which copy is visible — the hidden one is display:none and does not
            paint or animate). */}
        {liveEndpoint && (
          <aside className="rail">
            <div className="rail-head">
              <span className={`live-dot ${liveStatus === "open" ? "on" : ""}`} />
              <h2>Live</h2>
              <div className="rail-seg">
                {(
                  [
                    ["feed", "Feed"],
                    ["flow", "Flow"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={railView === id ? "active" : ""}
                    onClick={() => setRailView(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="rail-count">{liveSwaps.length}</span>
            </div>
            {railView === "feed" ? (
              <LiveTape
                rows={liveSwaps}
                nowSec={nowSec}
                onInspect={inspect}
                badgesForTrader={badgesForTrader}
              />
            ) : (
              <FlowList rows={liveFlow} onInspect={inspect} />
            )}
          </aside>
        )}
      </div>

      {inspector && (
        <DetailDrawer
          inspector={inspector}
          loading={detailLoading}
          error={detailError}
          creator={creatorDetail}
          launch={launchDetail}
          pnl={walletDetail}
          relations={walletRelations}
          funders={walletFunders}
          badgesForTrader={badgesForTrader}
          onClose={closeInspector}
          onInspect={inspect}
          nowSec={nowSec}
        />
      )}
    </div>
  );
}

function CreatorGraph({
  rows,
  onInspect,
  tall,
}: {
  rows: Array<
    CreatorBrief & { rank: number; pct: number; metricLabel: string }
  >;
  onInspect: (a: string, k: AddressKind) => void;
  tall?: boolean;
}) {
  if (rows.length === 0) {
    return <div className="empty">No creators indexed yet.</div>;
  }
  return (
    <div className="graph-list" style={tall ? undefined : { maxHeight: 340, overflowY: "auto" }}>
      {rows.map((c) => (
        <div className="graph-row" key={c.id}>
          <div className="graph-meta">
            <div className="left">
              <div>
                <span className="rank">#{c.rank}</span>
                <AddressLink address={c.id} kind="creator" onInspect={onInspect} />
              </div>
              <span style={{ color: "var(--faint)", fontSize: 11 }}>
                {formatInt(c.liveLaunchCount)} live · {formatUsd(c.totalVolumeUSD)} vol
                {c.firstLaunchTimestamp
                  ? ` · first ${formatTs(c.firstLaunchTimestamp)}`
                  : ""}
              </span>
            </div>
            <span className="num" style={{ fontFamily: "var(--mono)", fontSize: 12 }}>
              {c.metricLabel}
            </span>
          </div>
          <div className="bar-track">
            <div className="bar-fill" style={{ width: `${c.pct}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function TokenTable({
  rows,
  showMultiple,
  onInspect,
  nowSec,
  win,
  windows,
}: {
  rows: TokenBrief[];
  showMultiple: boolean;
  onInspect: (a: string, k: AddressKind) => void;
  nowSec: number;
  win: Window;
  windows: Record<string, TokenWindow>;
}) {
  if (rows.length === 0) {
    return <div className="empty">No token rows match.</div>;
  }
  const volLabel = win === "all" ? "Volume (all)" : `Volume ${win}`;
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Token</th>
            <th>Contract</th>
            <th>Creator</th>
            <th className="right">Price</th>
            <th className="right">Mcap</th>
            <th className="right">{volLabel}</th>
            <th className="right">{win === "all" ? "Mult" : `Δ ${win}`}</th>
            {showMultiple && win !== "all" && <th className="right">Mult</th>}
            <th>Created</th>
            <th>Age</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => {
            const c = creatorOf(t);
            const created = createdOf(t);
            const w = windows[t.id.toLowerCase()] ?? windows[t.id];
            const txns = windowTxns(w, win);
            return (
              <tr key={t.id}>
                <td>
                  <div className="token">
                    <span className="sym">
                      {t.symbol || "—"}
                      <Badges
                        specs={tokenBadges({
                          createdAtTimestamp: created,
                          uniqueTraders: t.uniqueTraders,
                          priceMultiple: t.priceMultiple,
                          nowSec,
                        })}
                        max={2}
                      />
                    </span>
                    <span className="name">{t.name}</span>
                  </div>
                </td>
                <td>
                  <AddressLink address={t.id} kind="token" onInspect={onInspect} />
                </td>
                <td>
                  {c ? (
                    <AddressLink
                      address={c.id}
                      kind="creator"
                      onInspect={onInspect}
                      badges={creatorBadges(c)}
                    />
                  ) : (
                    "—"
                  )}
                </td>
                <td className="num right">{formatUsd(t.priceUSD)}</td>
                <td className="num right">{formatUsd(t.marketCapUSD)}</td>
                <td className="num right">
                  {formatUsd(windowVolume(w, win, t.volumeUSD))}
                  {txns !== null && (
                    <span className="sub-metric">{formatInt(txns)} txns</span>
                  )}
                </td>
                <td className="num right">
                  {win === "all" ? (
                    formatMultiple(t.priceMultiple)
                  ) : (
                    <DeltaCell pct={windowChange(w, win)} />
                  )}
                </td>
                {showMultiple && win !== "all" && (
                  <td className="num right">{formatMultiple(t.priceMultiple)}</td>
                )}
                <td className="num">{formatDate(created)}</td>
                <td className="num" title={formatTs(created)}>
                  {formatAge(created, nowSec)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Smart-money leaderboard.
 *
 * Default sort is REALIZED pnl, not total. Realized is money that actually
 * moved: proceeds minus the basis of what was sold. Total folds in unrealized,
 * which is a claim about a bag nobody has exited yet — useful, but not the
 * thing to rank strangers by.
 */
function WalletTable({
  rows,
  nowSec,
  onInspect,
}: {
  rows: WalletPnl[];
  nowSec: number;
  onInspect: (a: string, k: AddressKind) => void;
}) {
  if (rows.length === 0) return <div className="empty">No wallets match.</div>;
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Wallet</th>
            <th className="right">Realized</th>
            <th className="right">Unrealized</th>
            <th className="right">Total</th>
            <th className="right">ROI</th>
            <th className="right">Win rate</th>
            <th className="right">Tokens</th>
            <th>Last trade</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((w) => {
            const realized = nz(w.realizedPnlUSD);
            const unreal = nz(w.unrealizedPnlUSD);
            const total = nz(w.totalPnlUSD);
            const roi = w.roi === null ? null : nz(w.roi);
            return (
              <tr key={w.id}>
                <td>
                  <AddressLink
                    address={w.wallet}
                    kind="trader"
                    onInspect={onInspect}
                    badges={walletBadges(w)}
                  />
                </td>
                <td className={`num right ${pnlClass(realized)}`}>
                  {signedUsd(realized)}
                  <span className="sub-metric">
                    {formatUsd(w.usdSpent)} in
                  </span>
                </td>
                <td className={`num right ${pnlClass(unreal)}`}>
                  {signedUsd(unreal)}
                  {w.liquidityCapped && <span className="sub-metric">capped</span>}
                </td>
                <td className={`num right ${pnlClass(total)}`}>
                  {signedUsd(total)}
                </td>
                <td className="num right">{formatRoi(roi)}</td>
                <td className="num right">
                  {(nz(w.winRate) * 100).toFixed(0)}%
                  <span className="sub-metric">
                    {formatInt(w.winners)}W / {formatInt(w.losers)}L
                  </span>
                </td>
                <td className="num right">
                  {formatInt(w.tokensTraded)}
                  <span className="sub-metric">{formatInt(w.swapCount)} swaps</span>
                </td>
                <td className="num" title={formatTs(w.lastTradeAt)}>
                  {formatAge(w.lastTradeAt, nowSec)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function LaunchTable({
  rows,
  loading,
  onInspect,
  nowSec,
}: {
  rows: LaunchRow[];
  loading: boolean;
  onInspect: (a: string, k: AddressKind) => void;
  nowSec: number;
}) {
  if (rows.length === 0) {
    return <div className="empty">{loading ? "Loading…" : "No launches yet."}</div>;
  }
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Token</th>
            <th>Contract</th>
            <th>Status</th>
            <th className="right">Price</th>
            <th className="right">Mcap</th>
            <th className="right">Volume</th>
            <th>Creator</th>
            <th className="right">#</th>
            <th>Created</th>
            <th>Age</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((l) => (
            <tr key={l.id}>
              <td>
                <div className="token">
                  <span className="sym">{l.token.symbol || "—"}</span>
                  <span className="name">{l.token.name}</span>
                </div>
              </td>
              <td>
                <AddressLink address={l.id} kind="token" onInspect={onInspect} />
              </td>
              <td>
                <span className={statusClass(l.status)}>{l.status}</span>
              </td>
              <td className="num right">{formatUsd(l.token.priceUSD)}</td>
              <td className="num right">{formatUsd(l.token.marketCapUSD)}</td>
              <td className="num right">{formatUsd(l.token.volumeUSD)}</td>
              <td>
                <AddressLink
                  address={l.creator.id}
                  kind="creator"
                  onInspect={onInspect}
                />
              </td>
              <td className="num right">{formatInt(l.creator.launchCount)}</td>
              <td className="num">{formatDate(l.createdAtTimestamp)}</td>
              <td className="num" title={formatTs(l.createdAtTimestamp)}>
                {formatAge(l.createdAtTimestamp, nowSec)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AlphaAuctionList({
  rows,
  onInspect,
  nowSec,
}: {
  rows: AuctionRow[];
  onInspect: (a: string, k: AddressKind) => void;
  nowSec: number;
}) {
  if (rows.length === 0) return <div className="empty">No heated auctions yet.</div>;
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Token</th>
            <th>Contract</th>
            <th className="right">Bid USD</th>
            <th>Creator</th>
            <th>Age</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.id}>
              <td className="sym">{a.token?.symbol || "—"}</td>
              <td>
                <AddressLink
                  address={a.token?.id || a.launch?.id || ""}
                  kind="token"
                  onInspect={onInspect}
                />
              </td>
              <td className="num right">{formatUsd(a.totalBidUSD)}</td>
              <td>
                <AddressLink
                  address={a.launch?.creator.id || ""}
                  kind="creator"
                  onInspect={onInspect}
                />
              </td>
              <td className="num">
                {formatAge(a.launch?.createdAtTimestamp, nowSec)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AlphaGradList({
  rows,
  onInspect,
  nowSec,
}: {
  rows: LaunchRow[];
  onInspect: (a: string, k: AddressKind) => void;
  nowSec: number;
}) {
  if (rows.length === 0) return <div className="empty">No graduated launches yet.</div>;
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Token</th>
            <th>Contract</th>
            <th className="right">Mcap</th>
            <th>Creator</th>
            <th>Age</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((l) => (
            <tr key={l.id}>
              <td className="sym">{l.token.symbol || "—"}</td>
              <td>
                <AddressLink address={l.id} kind="token" onInspect={onInspect} />
              </td>
              <td className="num right">{formatUsd(l.token.marketCapUSD)}</td>
              <td>
                <AddressLink
                  address={l.creator.id}
                  kind="creator"
                  onInspect={onInspect}
                />
              </td>
              <td className="num">{formatAge(l.createdAtTimestamp, nowSec)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The pushed feed, as opposed to `SwapTape` below which renders a polled
 * snapshot. Rows animate in once, on their first render — `fresh` is keyed off
 * the newest batch rather than the whole list, so an existing row does not
 * re-animate every time something arrives above it.
 */
/**
 * Where the money is going, right now.
 *
 * The raw tape answers "what just happened"; it cannot answer "what is being
 * accumulated", because a token being bought forty times in a minute looks
 * exactly like forty unrelated rows scrolling past. This is the same window
 * folded per token, with the split bar showing buy versus sell pressure — the
 * shape a trader actually reads before deciding whether to chase.
 */
function FlowList({
  rows,
  onInspect,
}: {
  rows: FlowRow[];
  onInspect: (a: string, k: AddressKind) => void;
}) {
  if (rows.length === 0) {
    return <div className="empty">Waiting for the next swap…</div>;
  }
  const peak = Math.max(...rows.map((r) => r.buyUSD + r.sellUSD), 1);

  return (
    <div className="flow">
      {rows.map((r) => {
        const gross = r.buyUSD + r.sellUSD;
        const buyPct = gross > 0 ? (r.buyUSD / gross) * 100 : 50;
        return (
          <div className="flow-row" key={r.token_id}>
            <div className="flow-top">
              <span className="flow-sym">
                {r.symbol || "—"}
                <AddressLink
                  address={r.token_id}
                  kind="token"
                  onInspect={onInspect}
                />
              </span>
              <span className={`flow-net ${r.netUSD >= 0 ? "pnl-pos" : "pnl-neg"}`}>
                {signedUsd(r.netUSD)}
              </span>
            </div>
            {/* Two bars in one: the split says direction, the total width says
                how much of the window's money this token took. */}
            <div
              className="flow-bar"
              style={{ width: `${Math.max(8, (gross / peak) * 100)}%` }}
            >
              <i className="fb-buy" style={{ width: `${buyPct}%` }} />
              <i className="fb-sell" style={{ width: `${100 - buyPct}%` }} />
            </div>
            <div className="flow-meta">
              <span>{formatUsd(gross)}</span>
              <span>
                {r.buyers}B / {r.sellers}S · {r.trades} tx
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Who put the bag there.
 *
 * This panel makes a categorically stronger claim than "Related wallets" below
 * it, and is styled to look different for that reason: every row here is a
 * receipt for a transfer that actually happened on chain, not a correlation.
 *
 * The badges are ordered by how much they should change your mind:
 *   SEEDED      - sent ETH before this wallet had ever sent a transaction.
 *                 A wallet funded from empty and then trading launches is an
 *                 operated wallet, not a person who found the site.
 *   PRE-LAUNCH  - moved tokens before that token had ever traded. There is no
 *                 innocent reading of receiving supply before a market exists.
 *   CREATOR     - the sender launched the token they sent.
 */
function FundingPanel({
  funders,
  onInspect,
  badgesForTrader,
}: {
  funders: Funder[] | null;
  onInspect: (a: string, k: AddressKind) => void;
  badgesForTrader: (a: string) => BadgeSpec[];
}) {
  if (funders === null || funders.length === 0) return null;

  return (
    <>
      <div className="panel-head" style={{ marginTop: 18 }}>
        <h2>
          Funded by
          <Info side="left">
            On-chain receipts, not correlation. <strong>Seeded</strong> means
            this address sent ETH before the wallet had ever sent a transaction
            of its own. <strong>Pre-launch</strong> means it moved tokens before
            that token had ever traded — supply handed out before a market
            existed. Pool-routed transfers are excluded, so ordinary trading
            never shows up here.
          </Info>
        </h2>
        <span className="panel-meta">{funders.length}</span>
      </div>
      <div className="rel fund">
        {funders.map((f) => (
          <div className="rel-row" key={f.address}>
            <div className="rel-top">
              <AddressLink
                address={f.address}
                kind="trader"
                onInspect={onInspect}
                badges={badgesForTrader(f.address)}
              />
              {f.seededFresh && <span className="fund-tag hot">seeded</span>}
              {f.preTradeTokens > 0 && (
                <span className="fund-tag hot">
                  pre-launch ×{f.preTradeTokens}
                </span>
              )}
              {f.isCreator && <span className="fund-tag">creator</span>}
            </div>
            <div className="rel-meta">
              <span>
                {f.ethIn > 0 ? `${f.ethIn.toFixed(4)} ETH in` : "no ETH"}
                {f.tokens > 0 ? ` · ${f.tokens} token${f.tokens === 1 ? "" : "s"}` : ""}
              </span>
              <span>
                {f.maxSupplyShare > 0
                  ? `${(f.maxSupplyShare * 100).toFixed(2)}% supply`
                  : ""}
              </span>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

/**
 * Who else is standing in these pools.
 *
 * This is explicitly NOT a funding graph — see lib/relations.ts. It ranks other
 * wallets by how much of this wallet's book they share, weighted by how rare
 * each shared token is, and it treats entering the same token within ten
 * minutes as the strong signal it is. A fresh wallet that co-entered four
 * illiquid launches alongside a known winner is the thing worth seeing.
 */
function RelationPanel({
  relations,
  onInspect,
  badgesForTrader,
}: {
  relations: Relation[] | null;
  onInspect: (a: string, k: AddressKind) => void;
  badgesForTrader: (a: string) => BadgeSpec[];
}) {
  if (relations === null) {
    return (
      <>
        <div className="panel-head" style={{ marginTop: 18 }}>
          <h2>Related wallets</h2>
        </div>
        <div className="loading">Looking for company…</div>
      </>
    );
  }
  if (relations.length === 0) return null;

  return (
    <>
      <div className="panel-head" style={{ marginTop: 18 }}>
        <h2>
          Related wallets
          <Info side="left">
            Wallets that traded the same tokens, ranked by how <em>rare</em>{" "}
            those tokens are and whether both entered within ten minutes of each
            other. <strong>Co-entry</strong> is the strong signal — repeated
            simultaneous entries into thin launches mean one operator. This is
            correlation from swap data, not a funding trail: transfers are not
            indexed, so it cannot show who paid for whose gas.
          </Info>
        </h2>
        <span className="panel-meta">{relations.length}</span>
      </div>
      <div className="rel">
        {relations.map((r) => (
          <div className="rel-row" key={r.wallet}>
            <div className="rel-top">
              <AddressLink
                address={r.wallet}
                kind="trader"
                onInspect={onInspect}
                badges={badgesForTrader(r.wallet)}
              />
              {r.coEntries > 0 && (
                <span
                  className="rel-tag"
                  title={`Entered ${r.coEntries} of the shared tokens within 10 minutes of this wallet${
                    r.tightestSec !== null
                      ? ` · closest ${formatGap(r.tightestSec)}`
                      : ""
                  }`}
                >
                  {r.coEntries}× co-entry
                </span>
              )}
            </div>
            <div className="rel-bar">
              <i style={{ width: `${Math.max(3, r.score * 100)}%` }} />
            </div>
            <div className="rel-meta">
              <span>
                {r.shared} shared ·{" "}
                {r.tokens
                  .slice(0, 3)
                  .map((t) => t.symbol || "—")
                  .join(", ")}
                {r.tokens.length > 3 ? ` +${r.tokens.length - 3}` : ""}
              </span>
              <span className={pnlClass(r.sharedPnlUSD)}>
                {signedUsd(r.sharedPnlUSD)}
              </span>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

/** Compact gap rendering for co-entry times: seconds below a minute. */
function formatGap(sec: number): string {
  if (sec < 60) return `${Math.round(sec)}s`;
  return `${Math.round(sec / 60)}m`;
}

function LiveTape({
  rows,
  onInspect,
  nowSec,
  badgesForTrader,
}: {
  rows: LiveSwap[];
  onInspect: (a: string, k: AddressKind) => void;
  nowSec: number;
  badgesForTrader: (a: string) => BadgeSpec[];
}) {
  // A flash has to mean "this just happened". Applying it to every row meant
  // the first paint lit all sixty backfilled swaps at once — a wall of red and
  // green that says nothing, and the exact opposite of a tape you can read at a
  // glance. Only IDs that turn up *after* the feed is established ignite.
  const seen = useRef<Set<string>>(new Set());
  const settled = useRef(false);
  const ignited = useMemo(() => {
    if (!settled.current) return new Set<string>();
    const out = new Set<string>();
    for (const r of rows) if (!seen.current.has(r.id)) out.add(r.id);
    return out;
  }, [rows]);

  useEffect(() => {
    // Rebuilt rather than added to, so the set stays the size of the feed.
    seen.current = new Set(rows.map((r) => r.id));
    settled.current = true;
  }, [rows]);

  const firstId = rows[0]?.id;
  if (rows.length === 0) {
    return <div className="empty">Waiting for the next swap…</div>;
  }
  return (
    <div className="tape">
      {rows.map((s) => {
        const ago = Math.max(0, nowSec - nz(s.timestamp));
        const lit = ignited.has(s.id);
        return (
          <div
            key={s.id}
            className={`tape-row ${lit && s.id === firstId ? "fresh" : ""} ${
              lit ? (s.isBuy ? "flash-buy" : "flash-sell") : ""
            }`}
          >
            <span className={`side ${s.isBuy ? "buy" : "sell"}`}>
              {s.isBuy ? "BUY" : "SELL"}
            </span>
            <span>
              {s.token?.symbol || "—"}{" "}
              <AddressLink
                address={s.token?.id || s.token_id}
                kind="token"
                onInspect={onInspect}
              />
            </span>
            <span className="num">{formatUsd(s.amountUSD)}</span>
            <AddressLink
              address={s.origin}
              kind="trader"
              onInspect={onInspect}
              badges={badgesForTrader(s.origin)}
            />
            <span className="ago">
              {ago < 60 ? `${ago}s` : formatAge(s.timestamp, nowSec)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function SwapTape({
  rows,
  onInspect,
  nowSec,
}: {
  rows: NonNullable<AlphaData["sniperFlow"]>;
  onInspect: (a: string, k: AddressKind) => void;
  nowSec: number;
}) {
  if (rows.length === 0) return <div className="empty">No swaps indexed yet.</div>;
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Side</th>
            <th>Token</th>
            <th>Contract</th>
            <th className="right">USD</th>
            <th>Trader</th>
            <th>When</th>
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, 25).map((s, i) => (
            <tr key={`${s.timestamp}-${s.origin}-${i}`}>
              <td>
                <span className={s.isBuy ? "pill live" : "pill fail"}>
                  {s.isBuy ? "BUY" : "SELL"}
                </span>
              </td>
              <td>{s.token.symbol || "—"}</td>
              <td>
                <AddressLink
                  address={s.token.id || s.launch.id}
                  kind="token"
                  onInspect={onInspect}
                />
              </td>
              <td className="num right">{formatUsd(s.amountUSD)}</td>
              <td>
                <AddressLink address={s.origin} kind="trader" onInspect={onInspect} />
              </td>
              <td>
                <WhenCell ts={s.timestamp} nowSec={nowSec} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Per-wallet PnL, shown in the drawer for any trader address.
 *
 * Positions are listed by total PnL rather than size, because the question
 * being asked here is "is this wallet good", not "what does it hold".
 */
function WalletPnlPanel({
  pnl,
  nowSec,
  onInspect,
  relations,
  funders,
  badgesForTrader,
}: {
  pnl: { wallet: WalletPnl | null; positions: WalletPosition[] };
  nowSec: number;
  onInspect: (a: string, k: AddressKind) => void;
  relations: Relation[] | null;
  funders: Funder[] | null;
  badgesForTrader: (a: string) => BadgeSpec[];
}) {
  const w = pnl.wallet;
  if (!w) return null;
  const realized = nz(w.realizedPnlUSD);
  const unreal = nz(w.unrealizedPnlUSD);
  const total = nz(w.totalPnlUSD);

  return (
    <>
      <div className="panel-head" style={{ marginTop: 4 }}>
        <h2>Trading PnL</h2>
        <Badges specs={walletBadges(w)} max={4} />
      </div>

      <div className="stats drawer-stats">
        <div className="stat">
          <label>Realized</label>
          <strong className={pnlClass(realized)}>{signedUsd(realized)}</strong>
          <div className="sub">{formatUsd(w.usdSpent)} deployed</div>
        </div>
        <div className="stat">
          <label>Unrealized</label>
          <strong className={pnlClass(unreal)}>{signedUsd(unreal)}</strong>
          <div className="sub">
            {formatUsd(w.openValueUSD)} open
            {w.liquidityCapped ? " · capped" : ""}
          </div>
        </div>
        <div className="stat">
          <label>Total</label>
          <strong className={pnlClass(total)}>{signedUsd(total)}</strong>
          <div className="sub">
            {w.roi === null ? "—" : `${formatRoi(nz(w.roi))} ROI`}
          </div>
        </div>
      </div>

      <dl className="kv">
        <dt>Tokens traded</dt>
        <dd>
          {formatInt(w.tokensTraded)} · {formatInt(w.winners)} winners /{" "}
          {formatInt(w.losers)} losers
        </dd>
        <dt>Swaps</dt>
        <dd>{formatInt(w.swapCount)}</dd>
        <dt>Best / worst</dt>
        <dd>
          <span className={pnlClass(nz(w.bestTradePnlUSD))}>
            {signedUsd(w.bestTradePnlUSD)}
          </span>
          {" / "}
          <span className={pnlClass(nz(w.worstTradePnlUSD))}>
            {signedUsd(w.worstTradePnlUSD)}
          </span>
        </dd>
        <dt>Active</dt>
        <dd>
          {formatAge(w.firstTradeAt, nowSec)} ago → {formatAge(w.lastTradeAt, nowSec)} ago
        </dd>
      </dl>

      {!w.basisComplete && (
        <div className="note">
          This wallet sold more units than it bought in indexed pools — it
          received tokens by airdrop, auction settlement, or transfer. Those
          units have no cost basis.
        </div>
      )}

      <FundingPanel funders={funders} onInspect={onInspect} badgesForTrader={badgesForTrader} />

      <RelationPanel
        relations={relations}
        onInspect={onInspect}
        badgesForTrader={badgesForTrader}
      />

      <div className="panel-head" style={{ marginTop: 18 }}>
        <h2>Positions</h2>
        <span className="panel-meta">{pnl.positions.length} tokens</span>
      </div>
      {pnl.positions.length === 0 ? (
        <div className="empty">No positions.</div>
      ) : (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Token</th>
                <th className="right">In / Out</th>
                <th className="right">Holding</th>
                <th className="right">Realized</th>
                <th className="right">Total</th>
              </tr>
            </thead>
            <tbody>
              {pnl.positions.slice(0, 40).map((p) => (
                <tr key={p.id}>
                  <td>
                    <div className="token">
                      <span className="sym">{p.symbol || "—"}</span>
                      <AddressLink
                        address={p.token_id}
                        kind="token"
                        onInspect={onInspect}
                      />
                    </div>
                  </td>
                  <td className="num right">
                    {formatUsd(p.usdSpent)}
                    <span className="sub-metric">{formatUsd(p.usdReceived)} out</span>
                  </td>
                  <td className="num right">
                    {formatUsd(p.holdingsValueUSD)}
                    {p.liquidityCapped && <span className="sub-metric">capped</span>}
                  </td>
                  <td className={`num right ${pnlClass(nz(p.realizedPnlUSD))}`}>
                    {signedUsd(p.realizedPnlUSD)}
                  </td>
                  <td className={`num right ${pnlClass(nz(p.totalPnlUSD))}`}>
                    {signedUsd(p.totalPnlUSD)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function DetailDrawer({
  inspector,
  loading,
  error,
  creator,
  launch,
  pnl,
  relations,
  funders,
  badgesForTrader,
  onClose,
  onInspect,
  nowSec,
}: {
  inspector: NonNullable<Inspector>;
  loading: boolean;
  error: string | null;
  creator: CreatorDetail | null;
  launch: LaunchDetail | null;
  pnl: { wallet: WalletPnl | null; positions: WalletPosition[] } | null;
  relations: Relation[] | null;
  funders: Funder[] | null;
  badgesForTrader: (a: string) => BadgeSpec[];
  onClose: () => void;
  onInspect: (a: string, k: AddressKind) => void;
  nowSec: number;
}) {
  const title =
    inspector.kind === "creator"
      ? "Creator"
      : inspector.kind === "trader"
        ? "Address"
        : "Token / launch";

  const { drawerRef, style, handleProps } = useDrawerSize();

  return (
    <>
      <button type="button" className="drawer-backdrop" aria-label="Close" onClick={onClose} />
      <aside
        className="drawer"
        role="dialog"
        aria-label={title}
        ref={drawerRef}
        style={style}
      >
        <div className="drawer-resize" {...handleProps} />
        <div className="drawer-head">
          <div>
            <h2>{title}</h2>
            <div className="full">{inspector.id}</div>
          </div>
          <button type="button" className="btn ghost" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="drawer-body">
          <div className="drawer-actions">
            <a
              className="btn ghost"
              href={
                inspector.kind === "token"
                  ? explorerToken(inspector.id)
                  : explorerAddress(inspector.id)
              }
              target="_blank"
              rel="noreferrer"
            >
              Explorer
            </a>
            <button
              type="button"
              className="btn ghost"
              onClick={() => void navigator.clipboard.writeText(inspector.id)}
            >
              Copy
            </button>
          </div>

          {loading && <div className="loading">Loading details…</div>}
          {/* "not indexed as a creator" is the expected answer for a pure
              trader, so it stops being an error the moment we have PnL. */}
          {error && !pnl?.wallet && <div className="error">{error}</div>}

          {pnl?.wallet && (
            <WalletPnlPanel
              pnl={pnl}
              nowSec={nowSec}
              onInspect={onInspect}
              relations={relations}
              funders={funders}
              badgesForTrader={badgesForTrader}
            />
          )}


          {creator && (
            <>
              <dl className="kv">
                <dt>Launches</dt>
                <dd>{formatInt(creator.launchCount)}</dd>
                <dt>Live</dt>
                <dd>{formatInt(creator.liveLaunchCount)}</dd>
                <dt>Volume</dt>
                <dd>{formatUsd(creator.totalVolumeUSD)}</dd>
                <dt>First launch</dt>
                <dd>
                  {formatTs(creator.firstLaunchTimestamp)}
                  <span style={{ color: "var(--faint)" }}>
                    {" "}
                    · {formatAge(creator.firstLaunchTimestamp, nowSec)} ago
                  </span>
                </dd>
                <dt>Last launch</dt>
                <dd>
                  {formatTs(creator.lastLaunchTimestamp)}
                  <span style={{ color: "var(--faint)" }}>
                    {" "}
                    · {formatAge(creator.lastLaunchTimestamp, nowSec)} ago
                  </span>
                </dd>
                <dt>Active span</dt>
                <dd>
                  {formatAge(creator.firstLaunchTimestamp, Number(creator.lastLaunchTimestamp))}
                  {" "}between first and last
                </dd>
              </dl>
              <h2 style={{ fontSize: 14, margin: "0 0 8px" }}>Tokens launched</h2>
              <div className="mini-list">
                {creator.launches.map((l) => (
                  <button
                    type="button"
                    className="mini-row"
                    key={l.id}
                    onClick={() => onInspect(l.id, "token")}
                    style={{
                      width: "100%",
                      textAlign: "left",
                      background: "none",
                      border: "none",
                      borderBottom: "1px solid var(--line)",
                      padding: "10px 0",
                      cursor: "pointer",
                    }}
                  >
                    <div className="token">
                      <span className="sym">{l.token.symbol || "—"}</span>
                      <span className="name">
                        <span className={statusClass(l.status)}>{l.status}</span>
                        {" · "}
                        {formatDate(l.createdAtTimestamp)} ·{" "}
                        {formatAge(l.createdAtTimestamp, nowSec)} old
                      </span>
                    </div>
                    <div className="num" style={{ fontFamily: "var(--mono)", fontSize: 12 }}>
                      {formatUsd(l.token.volumeUSD)}
                    </div>
                  </button>
                ))}
              </div>
            </>
          )}

          {launch && (
            <>
              <dl className="kv">
                <dt>Symbol</dt>
                <dd>
                  {launch.token.symbol} · {launch.token.name}
                </dd>
                <dt>Status</dt>
                <dd>
                  <span className={statusClass(launch.status)}>{launch.status}</span> /{" "}
                  {launch.path}
                </dd>
                <dt>Created</dt>
                <dd>{formatTs(launch.createdAtTimestamp)}</dd>
                <dt>Age</dt>
                <dd>{formatAge(launch.createdAtTimestamp, nowSec)}</dd>
                <dt>Block</dt>
                <dd>{formatInt(launch.createdAtBlock)}</dd>
                <dt>Price</dt>
                <dd>{formatUsd(launch.token.priceUSD)}</dd>
                <dt>Mcap</dt>
                <dd>{formatUsd(launch.token.marketCapUSD)}</dd>
                <dt>Volume</dt>
                <dd>{formatUsd(launch.token.volumeUSD)}</dd>
                <dt>Multiple</dt>
                <dd>{formatMultiple(launch.token.priceMultiple)}</dd>
                <dt>Traders</dt>
                <dd>
                  {formatInt(launch.token.uniqueTraders)} ·{" "}
                  {formatInt(launch.token.buyCount)} buy / {formatInt(launch.token.sellCount)}{" "}
                  sell
                </dd>
                <dt>Creator</dt>
                <dd>
                  <AddressLink
                    address={launch.creator.id}
                    kind="creator"
                    onInspect={onInspect}
                  />{" "}
                  ({formatInt(launch.creator.launchCount)} launches)
                </dd>
                {launch.strategy && (
                  <>
                    <dt>Strategy</dt>
                    <dd>
                      <AddressLink
                        address={launch.strategy}
                        kind="trader"
                        onInspect={onInspect}
                      />
                    </dd>
                  </>
                )}
                {launch.positionRecipient && (
                  <>
                    <dt>LP recipient</dt>
                    <dd>
                      <AddressLink
                        address={launch.positionRecipient}
                        kind="trader"
                        onInspect={onInspect}
                      />
                    </dd>
                  </>
                )}
                {launch.pool && (
                  <>
                    <dt>Pool</dt>
                    <dd style={{ wordBreak: "break-all" }}>{launch.pool.id}</dd>
                    <dt>Pool vol</dt>
                    <dd>{formatUsd(launch.pool.volumeUSD)}</dd>
                  </>
                )}
                {launch.auction && (
                  <>
                    <dt>Auction</dt>
                    <dd>
                      <AddressLink
                        address={launch.auction.id}
                        kind="auction"
                        onInspect={onInspect}
                      />
                    </dd>
                    <dt>Auction bid</dt>
                    <dd>
                      {formatUsd(launch.auction.totalBidUSD)} ·{" "}
                      {formatInt(launch.auction.bidCount)} bids
                    </dd>
                  </>
                )}
              </dl>
              <div className="drawer-actions">
                <a
                  className="btn ghost"
                  href={explorerTx(launch.createdAtTx)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Creation tx
                </a>
              </div>
            </>
          )}
        </div>
      </aside>
    </>
  );
}
