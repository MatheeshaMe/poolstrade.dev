import type { ReactNode } from "react";

export type BadgeTone = "good" | "bad" | "warn" | "info" | "muted";

export type BadgeSpec = {
  label: string;
  tone: BadgeTone;
  /** Shown on hover. Always say what the badge is derived from. */
  title: string;
};

export function Badge({ spec }: { spec: BadgeSpec }) {
  return (
    <span className={`badge ${spec.tone}`} title={spec.title}>
      {spec.label}
    </span>
  );
}

export function Badges({
  specs,
  max = 3,
}: {
  specs: BadgeSpec[];
  max?: number;
}): ReactNode {
  if (specs.length === 0) return null;
  const shown = specs.slice(0, max);
  const hidden = specs.length - shown.length;
  return (
    <span className="badges">
      {shown.map((s) => (
        <Badge key={s.label + s.title} spec={s} />
      ))}
      {hidden > 0 && (
        <span
          className="badge muted"
          title={specs
            .slice(max)
            .map((s) => `${s.label} — ${s.title}`)
            .join("\n")}
        >
          +{hidden}
        </span>
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Derivations.
//
// Every badge is a fact already in the data, not a score we invented. The
// thresholds are the only judgement, and they are declared here rather than
// scattered through JSX so they can be tuned in one place.
// ---------------------------------------------------------------------------

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Badges for a creator address, from launch history. */
export function creatorBadges(c: {
  launchCount?: string | number;
  liveLaunchCount?: string | number;
  totalVolumeUSD?: string | number;
  firstLaunchTimestamp?: string | number;
}): BadgeSpec[] {
  const out: BadgeSpec[] = [];
  const launches = num(c.launchCount);
  const live = num(c.liveLaunchCount);
  const vol = num(c.totalVolumeUSD);

  if (launches >= 20) {
    out.push({
      label: "factory",
      tone: "warn",
      title: `${launches} launches from this address — high-volume deployer, treat individual launches as low-signal`,
    });
  } else if (launches >= 5) {
    out.push({
      label: `${launches}x`,
      tone: "info",
      title: `Serial creator: ${launches} launches, ${live} still live`,
    });
  } else if (launches === 1) {
    out.push({
      label: "1st",
      tone: "muted",
      title: "First and only launch from this address",
    });
  }

  if (vol >= 1_000_000) {
    out.push({
      label: "$1m+",
      tone: "good",
      title: `Launches by this creator have traded $${Math.round(vol).toLocaleString()} in total`,
    });
  }

  // A creator with launches but none alive is the clearest rug-shaped pattern
  // the launch data can express on its own.
  if (launches >= 3 && live === 0) {
    out.push({
      label: "0 live",
      tone: "bad",
      title: `${launches} launches, none currently tradeable`,
    });
  }

  return out;
}

/** Badges for a trading wallet, from the PnL views. */
export function walletBadges(w: {
  totalPnlUSD?: string | number;
  realizedPnlUSD?: string | number;
  roi?: string | number | null;
  winRate?: string | number;
  tokensTraded?: string | number;
  swapCount?: string | number;
  basisComplete?: boolean;
  liquidityCapped?: boolean;
}): BadgeSpec[] {
  const out: BadgeSpec[] = [];
  const realized = num(w.realizedPnlUSD);
  const roi = w.roi == null ? null : num(w.roi);
  const winRate = num(w.winRate);
  const tokens = num(w.tokensTraded);
  const swaps = num(w.swapCount);

  if (realized >= 100_000) {
    out.push({
      label: "whale",
      tone: "good",
      title: `$${Math.round(realized).toLocaleString()} realized profit`,
    });
  } else if (realized >= 10_000) {
    out.push({
      label: "smart",
      tone: "good",
      title: `$${Math.round(realized).toLocaleString()} realized profit`,
    });
  } else if (realized <= -10_000) {
    out.push({
      label: "exit liq",
      tone: "bad",
      title: `$${Math.round(realized).toLocaleString()} realized loss`,
    });
  }

  if (roi !== null && roi >= 5 && tokens >= 3) {
    out.push({
      label: roi >= 100 ? "100x+" : `${Math.round(roi)}x`,
      tone: "good",
      title: `${roi.toFixed(1)}x return on capital deployed across ${tokens} tokens`,
    });
  }

  if (winRate >= 0.7 && tokens >= 5) {
    out.push({
      label: `${Math.round(winRate * 100)}% win`,
      tone: "info",
      title: `Profitable on ${Math.round(winRate * 100)}% of ${tokens} tokens traded`,
    });
  }

  // Bots are worth surfacing, not hiding: they are the fastest flow on chain.
  if (swaps >= 1000) {
    out.push({
      label: "bot",
      tone: "muted",
      title: `${Math.round(swaps).toLocaleString()} swaps — automated trading pattern`,
    });
  }

  if (w.basisComplete === false) {
    out.push({
      label: "no basis",
      tone: "warn",
      title:
        "Sold more than it bought in indexed pools — received tokens by airdrop, auction, or transfer. PnL overstates profit.",
    });
  }

  if (w.liquidityCapped) {
    out.push({
      label: "illiquid",
      tone: "warn",
      title:
        "Holdings are worth more than the token's 24h volume — unrealized PnL is capped at what could realistically be sold.",
    });
  }

  return out;
}

/** Badges for a token / launch row. */
export function tokenBadges(t: {
  status?: string | null;
  createdAtTimestamp?: string | number | null;
  firstSeenTimestamp?: string | number | null;
  uniqueTraders?: string | number;
  priceMultiple?: string | number;
  volume24h?: string | number;
  nowSec?: number;
}): BadgeSpec[] {
  const out: BadgeSpec[] = [];
  const created = num(t.createdAtTimestamp ?? t.firstSeenTimestamp);
  const now = t.nowSec ?? Math.floor(Date.now() / 1000);
  const ageSec = created > 0 ? now - created : Infinity;
  const traders = num(t.uniqueTraders);
  const mult = num(t.priceMultiple);

  if (ageSec < 3600) {
    out.push({
      label: "new",
      tone: "info",
      title: `Launched ${Math.max(1, Math.round(ageSec / 60))}m ago`,
    });
  }

  if (mult >= 100) {
    out.push({
      label: `${Math.round(mult)}x`,
      tone: "good",
      title: `Up ${Math.round(mult)}x from its initial price`,
    });
  } else if (mult > 0 && mult < 0.1) {
    out.push({
      label: "-90%",
      tone: "bad",
      title: `Down to ${(mult * 100).toFixed(1)}% of its initial price`,
    });
  }

  if (traders >= 1000) {
    out.push({
      label: "crowded",
      tone: "info",
      title: `${Math.round(traders).toLocaleString()} unique traders`,
    });
  } else if (traders > 0 && traders < 10) {
    out.push({
      label: "thin",
      tone: "warn",
      title: `Only ${traders} unique traders`,
    });
  }

  return out;
}
