import { useCallback, useEffect, useMemo, useState } from "react";
import { AddressLink, type AddressKind } from "./components/AddressLink";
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
  TOP_BY_VOLUME,
  TOP_MOVERS,
} from "./lib/queries";

type Tab = "overview" | "launches" | "creators" | "auctions" | "alpha" | "settings";
type CreatorSort = "launches" | "volume" | "earliest";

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
  { id: "overview", label: "Overview" },
  { id: "launches", label: "Launches" },
  { id: "creators", label: "Creators" },
  { id: "auctions", label: "Auctions" },
  { id: "alpha", label: "Alpha" },
  { id: "settings", label: "Settings" },
];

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
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [proxyOk, setProxyOk] = useState<boolean | null>(null);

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
      } catch {
        setProxyOk(false);
      }
    })();
  }, []);

  const filteredLaunches = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return launches;
    return launches.filter((l) => {
      const hay = [
        l.id,
        l.status,
        l.path,
        l.token.symbol,
        l.token.name,
        l.creator.id,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [launches, q]);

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
    const rows =
      creatorSort === "launches"
        ? creatorsByLaunches
        : creatorSort === "volume"
          ? creatorsByVolume
          : creatorsEarliest;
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
  }, [creatorSort, creatorsByLaunches, creatorsByVolume, creatorsEarliest]);

  return (
    <div className="app">
      <header className="brand">
        <div className="brand-mark">RH</div>
        <h1>Launchpad</h1>
        <p>Uniswap launches on Robinhood Chain · priced in USD</p>
      </header>

      <div className="search-wrap">
        <input
          className="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search tokens, creators, addresses…"
        />
      </div>

      <nav className="nav">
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

      {proxyOk === false && (
        <div className="error">
          Server proxy is not configured. Set <code>GOLDSKY_API_TOKEN</code> in
          Vercel env (or <code>dashboard/.env.local</code> for local dev) and
          redeploy. The token must never be pasted into the browser.
        </div>
      )}

      {error && <div className="error">{error}</div>}

      {meta && (
        <div className="banner">
          indexed block {formatInt(meta.block.number)}
          {" · "}
          ETH {formatUsd(global?.ethPriceUSD ?? "0")}
          {" · "}
          {meta.hasIndexingErrors ? "indexing errors" : "healthy"}
          {" · "}
          {proxyOk ? "proxy ok" : proxyOk === null ? "proxy…" : "proxy down"}
          {" · "}
          click any address for details
          {loading ? " · refreshing…" : ""}
        </div>
      )}

      {tab === "overview" && (
        <section className="panel">
          <div className="panel-head">
            <h2>Overview</h2>
            <button type="button" className="btn ghost" onClick={() => void refresh()}>
              Refresh
            </button>
          </div>

          <div className="stats">
            <div className="stat">
              <label>Total launches</label>
              <strong>{formatInt(global?.totalLaunches)}</strong>
              <div className="sub">{formatInt(global?.totalCreators)} creators</div>
            </div>
            <div className="stat">
              <label>Volume</label>
              <strong>{formatUsd(global?.totalVolumeUSD)}</strong>
              <div className="sub">{formatEth(global?.totalVolumeETH)}</div>
            </div>
            <div className="stat">
              <label>Swaps</label>
              <strong>{formatInt(global?.totalSwaps)}</strong>
              <div className="sub">{formatInt(global?.totalAuctions)} auctions</div>
            </div>
          </div>

          <div className="bars">
            {statusBars.map((row) => (
              <div className="bar-row" key={row.label}>
                <div className="bar-label">{row.label}</div>
                <div className="bar-track">
                  <div className="bar-fill" style={{ width: `${row.pct}%` }} />
                </div>
                <div className="bar-value">
                  {formatInt(row.value)}
                  <span className="dim">{row.detail}</span>
                </div>
              </div>
            ))}
          </div>

          <div className="section-gap">
            <div className="panel-head">
              <h2>Creator graph</h2>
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
            <CreatorGraph rows={creatorGraph} onInspect={inspect} />
          </div>

          <div className="section-gap grid-2">
            <div className="panel" style={{ padding: 14 }}>
              <div className="panel-head">
                <h2>Top by volume</h2>
              </div>
              <TokenTable
                rows={byVolume.slice(0, 10)}
                showMultiple={false}
                onInspect={inspect}
                nowSec={nowSec}
              />
            </div>
            <div className="panel" style={{ padding: 14 }}>
              <div className="panel-head">
                <h2>Top movers</h2>
              </div>
              <TokenTable
                rows={movers.slice(0, 10)}
                showMultiple
                onInspect={inspect}
                nowSec={nowSec}
              />
            </div>
          </div>
        </section>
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
            <h2>Creators</h2>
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
          <p className="hint" style={{ marginBottom: 14 }}>
            Creator = <code>tx.from</code> of the launch tx (not token.creator(), which is the
            launcher). Click an address to see every token they shipped.
          </p>
          <CreatorGraph rows={creatorGraph} onInspect={inspect} tall />

          <div className="section-gap">
            <div className="panel-head">
              <h2>First tokens ever launched</h2>
              <span className="panel-meta">by createdAtBlock asc</span>
            </div>
            <LaunchTable
              rows={earliest}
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
          {auctions.length === 0 ? (
            <div className="empty">{loading ? "Loading…" : "No running auctions yet."}</div>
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
                  {auctions.map((a) => (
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

      {tab === "alpha" && (
        <section className="panel">
          <div className="panel-head">
            <h2>Alpha signals</h2>
          </div>
          <div className="grid-2">
            <div>
              <div className="panel-head">
                <h2>Hot auctions</h2>
              </div>
              <AlphaAuctionList
                rows={alpha?.hotAuctions ?? []}
                onInspect={inspect}
                nowSec={nowSec}
              />
            </div>
            <div>
              <div className="panel-head">
                <h2>Just graduated</h2>
              </div>
              <AlphaGradList
                rows={alpha?.graduated ?? []}
                onInspect={inspect}
                nowSec={nowSec}
              />
            </div>
          </div>
          <div className="section-gap">
            <div className="panel-head">
              <h2>Recent swap tape</h2>
            </div>
            <SwapTape
              rows={alpha?.sniperFlow ?? []}
              onInspect={inspect}
              nowSec={nowSec}
            />
          </div>
        </section>
      )}

      {tab === "settings" && (
        <section className="panel">
          <div className="panel-head">
            <h2>Production</h2>
          </div>
          <div className="settings">
            <p className="hint">
              Auth is server-side only. The browser talks to{" "}
              <code>/api/graphql</code>; Vercel injects{" "}
              <code>GOLDSKY_API_TOKEN</code>. Tokens are never stored in
              localStorage or shipped in the JS bundle.
            </p>
            <dl className="kv">
              <dt>Proxy</dt>
              <dd>
                {proxyOk === null
                  ? "checking…"
                  : proxyOk
                    ? "configured"
                    : "missing GOLDSKY_API_TOKEN"}
              </dd>
              <dt>Indexed block</dt>
              <dd>{meta ? formatInt(meta.block.number) : "—"}</dd>
              <dt>ETH/USD</dt>
              <dd>{formatUsd(global?.ethPriceUSD ?? "0")}</dd>
              <dt>Indexing errors</dt>
              <dd>
                {meta
                  ? meta.hasIndexingErrors
                    ? "yes"
                    : "no"
                  : "—"}
              </dd>
            </dl>
            <div className="toolbar">
              <button type="button" className="btn" onClick={() => void refresh()}>
                Refresh data
              </button>
            </div>
          </div>
        </section>
      )}

      {inspector && (
        <DetailDrawer
          inspector={inspector}
          loading={detailLoading}
          error={detailError}
          creator={creatorDetail}
          launch={launchDetail}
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
}: {
  rows: TokenBrief[];
  showMultiple: boolean;
  onInspect: (a: string, k: AddressKind) => void;
  nowSec: number;
}) {
  if (rows.length === 0) {
    return <div className="empty">No token rows yet.</div>;
  }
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
            <th className="right">Volume</th>
            {showMultiple && <th className="right">Mult</th>}
            <th>Created</th>
            <th>Age</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => {
            const c = creatorOf(t);
            const created = createdOf(t);
            return (
              <tr key={t.id}>
                <td>
                  <div className="token">
                    <span className="sym">{t.symbol || "—"}</span>
                    <span className="name">{t.name}</span>
                  </div>
                </td>
                <td>
                  <AddressLink address={t.id} kind="token" onInspect={onInspect} />
                </td>
                <td>
                  {c ? (
                    <AddressLink address={c.id} kind="creator" onInspect={onInspect} />
                  ) : (
                    "—"
                  )}
                </td>
                <td className="num right">{formatUsd(t.priceUSD)}</td>
                <td className="num right">{formatUsd(t.marketCapUSD)}</td>
                <td className="num right">{formatUsd(t.volumeUSD)}</td>
                {showMultiple && (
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

function DetailDrawer({
  inspector,
  loading,
  error,
  creator,
  launch,
  onClose,
  onInspect,
  nowSec,
}: {
  inspector: NonNullable<Inspector>;
  loading: boolean;
  error: string | null;
  creator: CreatorDetail | null;
  launch: LaunchDetail | null;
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

  return (
    <>
      <button type="button" className="drawer-backdrop" aria-label="Close" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-label={title}>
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
          {error && <div className="error">{error}</div>}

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
