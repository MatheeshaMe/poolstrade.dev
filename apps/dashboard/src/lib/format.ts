export function formatUsd(value: string | number | null | undefined, digits = 2): string {
  const n = typeof value === "string" ? Number(value) : value ?? 0;
  if (!Number.isFinite(n) || n === 0) return "$0.00";
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `$${(n / 1_000).toFixed(2)}K`;
  if (abs >= 1) return `$${n.toFixed(digits)}`;
  if (abs >= 0.01) return `$${n.toFixed(4)}`;
  if (abs >= 0.0001) return `$${n.toFixed(6)}`;
  return `$${n.toExponential(2)}`;
}

export function formatEth(value: string | number | null | undefined): string {
  const n = typeof value === "string" ? Number(value) : value ?? 0;
  if (!Number.isFinite(n) || n === 0) return "0 ETH";
  if (n >= 1000) return `${(n / 1000).toFixed(2)}K ETH`;
  if (n >= 1) return `${n.toFixed(3)} ETH`;
  return `${n.toFixed(5)} ETH`;
}

export function formatInt(value: string | number | null | undefined): string {
  const n = typeof value === "string" ? Number(value) : value ?? 0;
  if (!Number.isFinite(n)) return "0";
  return new Intl.NumberFormat("en-US").format(Math.round(n));
}

export function formatMultiple(value: string | number | null | undefined): string {
  const n = typeof value === "string" ? Number(value) : value ?? 0;
  if (!Number.isFinite(n) || n === 0) return "—";
  return `${n.toFixed(2)}×`;
}

export function shortAddr(addr: string | null | undefined, size = 4): string {
  if (!addr) return "—";
  if (addr.length < 12) return addr;
  return `${addr.slice(0, 2 + size)}…${addr.slice(-size)}`;
}

export function formatTs(ts: string | number | null | undefined): string {
  const n = typeof ts === "string" ? Number(ts) : ts ?? 0;
  if (!n) return "—";
  return new Date(n * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Calendar date only — e.g. "Aug 5, 2026" */
export function formatDate(ts: string | number | null | undefined): string {
  const n = typeof ts === "string" ? Number(ts) : ts ?? 0;
  if (!n) return "—";
  return new Date(n * 1000).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/**
 * Relative age from unix seconds — e.g. "12s", "4m", "2h 15m", "3d 4h", "2mo".
 * Uses `nowSec` so callers can pass a ticking clock.
 */
export function formatAge(
  ts: string | number | null | undefined,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const n = typeof ts === "string" ? Number(ts) : ts ?? 0;
  if (!n) return "—";
  let sec = Math.max(0, nowSec - n);
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hours < 48) return remM > 0 ? `${hours}h ${remM}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  if (days < 60) return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
  const months = Math.floor(days / 30);
  const remD = days % 30;
  if (months < 24) return remD > 0 ? `${months}mo ${remD}d` : `${months}mo`;
  const years = Math.floor(days / 365);
  return `${years}y`;
}

export function statusClass(status: string): string {
  if (status === "LIVE") return "pill live";
  if (status === "AUCTIONING") return "pill auction";
  if (status === "MIGRATION_FAILED") return "pill fail";
  return "pill muted";
}
