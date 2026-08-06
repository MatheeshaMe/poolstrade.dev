import { useState, type MouseEvent } from "react";
import { shortAddr } from "../lib/format";
import { explorerAddress, explorerToken } from "../lib/explorer";
import { Badges, type BadgeSpec } from "./Badge";

export type AddressKind = "creator" | "token" | "trader" | "pool" | "auction" | "tx";

type Props = {
  address: string;
  kind?: AddressKind;
  label?: string;
  onInspect?: (address: string, kind: AddressKind) => void;
  /** Derived from data already on the row — see components/Badge.tsx. */
  badges?: BadgeSpec[];
};

export function AddressLink({
  address,
  kind = "token",
  label,
  onInspect,
  badges,
}: Props) {
  const [copied, setCopied] = useState(false);
  if (!address) return <span className="addr">—</span>;

  const display = label || shortAddr(address, 4);
  const href =
    kind === "token" ? explorerToken(address) : explorerAddress(address);

  const copy = async (e: MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      /* ignore */
    }
  };

  return (
    <span className="addr-chip">
      <button
        type="button"
        className="addr-main"
        title={address}
        onClick={() => onInspect?.(address, kind)}
      >
        {display}
      </button>
      <button
        type="button"
        className="addr-icon"
        title={copied ? "Copied" : "Copy"}
        onClick={copy}
      >
        {copied ? "✓" : "⧉"}
      </button>
      <a
        className="addr-icon"
        href={href}
        target="_blank"
        rel="noreferrer"
        title="Open in explorer"
        onClick={(e) => e.stopPropagation()}
      >
        ↗
      </a>
      {badges && badges.length > 0 && <Badges specs={badges} />}
    </span>
  );
}
