/**
 * Address relationships.
 *
 * WHAT THIS CANNOT DO, stated up front so nobody reads more into the output
 * than is there: this indexer records swaps, not transfers. There is no
 * `from -> to` edge anywhere in the data, so "wallet B was funded by wallet A"
 * is not computable here. Any UI built on this must not claim funding.
 *
 * What it can do is measure *co-entry*. Two wallets that keep buying into the
 * same thinly-held launches within the same few minutes are related in the way
 * that actually matters for launch sniping — same operator, same bot, same
 * group — and that shows up clearly in swap data alone.
 *
 * The scoring has one idea behind it: a shared token is only evidence if the
 * token is rare. Both of us holding the chain's most-traded token says nothing;
 * both of us holding the same 40-holder launch says a great deal. So each
 * shared token is weighted by the inverse of how many wallets came back in the
 * peer set for it, and co-entry inside CO_ENTRY_SEC multiplies that weight.
 */

export type PeerRow = {
  wallet: string;
  token_id: string;
  symbol: string | null;
  usdSpent: string | null;
  usdReceived: string | null;
  totalPnlUSD: string | null;
  roi: string | null;
  swapCount: string | null;
  buyCount: string | null;
  sellCount: string | null;
  firstTradeAt: string | null;
  lastTradeAt: string | null;
};

export type SeedPosition = {
  token_id: string;
  symbol?: string | null;
  firstTradeAt?: string | null;
};

export type Relation = {
  wallet: string;
  /** Tokens this peer and the subject both traded. */
  shared: number;
  /** Of those, how many they entered within CO_ENTRY_SEC of each other. */
  coEntries: number;
  /** Tightest co-entry gap in seconds, or null if never close. */
  tightestSec: number | null;
  /** Rarity-weighted strength, 0..1, for sorting and the bar. */
  score: number;
  /** Their total PnL across the shared tokens only. */
  sharedPnlUSD: number;
  /** Symbols of the shared tokens, rarest first, for the tooltip. */
  tokens: Array<{ symbol: string | null; token_id: string; gapSec: number | null }>;
};

/** Two entries closer than this in the same token count as coordinated. */
const CO_ENTRY_SEC = 600;
/** A token held by more wallets than this carries almost no signal. */
const CROWD_FLOOR = 60;

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/**
 * @param seed     the subject wallet's own positions (from WalletDetail)
 * @param peers    every other wallet's row in those same tokens
 */
export function buildRelations(
  seed: SeedPosition[],
  peers: PeerRow[],
  limit = 12,
): Relation[] {
  if (seed.length === 0 || peers.length === 0) return [];

  const seedEntry = new Map<string, number>();
  const seedSymbol = new Map<string, string | null | undefined>();
  for (const p of seed) {
    seedEntry.set(p.token_id, num(p.firstTradeAt));
    seedSymbol.set(p.token_id, p.symbol);
  }

  // How contested each token is, measured on the peer set we actually got
  // back. This is the rarity term — it is why a peer sharing three dead
  // launches outranks one sharing three of the chain's busiest tokens.
  const holders = new Map<string, number>();
  for (const r of peers) {
    holders.set(r.token_id, (holders.get(r.token_id) ?? 0) + 1);
  }

  const byWallet = new Map<string, PeerRow[]>();
  for (const r of peers) {
    if (!r.wallet) continue;
    const list = byWallet.get(r.wallet);
    if (list) list.push(r);
    else byWallet.set(r.wallet, [r]);
  }

  const out: Relation[] = [];
  for (const [wallet, rows] of byWallet) {
    let score = 0;
    let coEntries = 0;
    let tightest: number | null = null;
    let sharedPnl = 0;
    const tokens: Relation["tokens"] = [];

    for (const r of rows) {
      const mine = seedEntry.get(r.token_id);
      if (mine === undefined) continue;

      const crowd = Math.min(holders.get(r.token_id) ?? 1, CROWD_FLOOR);
      const rarity = 1 / Math.sqrt(crowd);

      const theirs = num(r.firstTradeAt);
      const gap =
        mine > 0 && theirs > 0 ? Math.abs(mine - theirs) : null;

      let weight = rarity;
      if (gap !== null && gap <= CO_ENTRY_SEC) {
        coEntries += 1;
        if (tightest === null || gap < tightest) tightest = gap;
        // A simultaneous entry into a rare token is the whole signal, so it is
        // worth several times a merely-shared one.
        weight *= 3 - (2 * gap) / CO_ENTRY_SEC;
      }

      score += weight;
      sharedPnl += num(r.totalPnlUSD);
      tokens.push({
        symbol: r.symbol ?? seedSymbol.get(r.token_id) ?? null,
        token_id: r.token_id,
        gapSec: gap,
      });
    }

    if (tokens.length === 0) continue;
    tokens.sort((a, b) => {
      const ga = a.gapSec ?? Infinity;
      const gb = b.gapSec ?? Infinity;
      return ga - gb;
    });

    out.push({
      wallet,
      shared: tokens.length,
      coEntries,
      tightestSec: tightest,
      score,
      sharedPnlUSD: sharedPnl,
      tokens,
    });
  }

  // Normalise to 0..1 against the strongest relation present, so the bar means
  // "compared to this wallet's closest associate" rather than an absolute that
  // would be meaningless across wallets with different position counts.
  const top = out.reduce((m, r) => Math.max(m, r.score), 0);
  if (top > 0) for (const r of out) r.score = r.score / top;

  out.sort(
    (a, b) =>
      b.coEntries - a.coEntries ||
      b.score - a.score ||
      b.shared - a.shared,
  );
  return out.slice(0, limit);
}

/** Rolling buy/sell pressure per token, computed over the live feed window. */
export type FlowRow = {
  token_id: string;
  symbol: string | null;
  buyUSD: number;
  sellUSD: number;
  netUSD: number;
  trades: number;
  buyers: number;
  sellers: number;
};

export function buildFlow(
  swaps: Array<{
    token_id: string;
    token?: { id?: string; symbol?: string | null } | null;
    isBuy: boolean;
    amountUSD: string | null;
    origin: string | null;
  }>,
): FlowRow[] {
  const acc = new Map<
    string,
    FlowRow & { buyerSet: Set<string>; sellerSet: Set<string> }
  >();

  for (const s of swaps) {
    const id = s.token?.id ?? s.token_id;
    if (!id) continue;
    let row = acc.get(id);
    if (!row) {
      row = {
        token_id: id,
        symbol: s.token?.symbol ?? null,
        buyUSD: 0,
        sellUSD: 0,
        netUSD: 0,
        trades: 0,
        buyers: 0,
        sellers: 0,
        buyerSet: new Set(),
        sellerSet: new Set(),
      };
      acc.set(id, row);
    }
    const usd = num(s.amountUSD);
    row.trades += 1;
    if (s.isBuy) {
      row.buyUSD += usd;
      if (s.origin) row.buyerSet.add(s.origin);
    } else {
      row.sellUSD += usd;
      if (s.origin) row.sellerSet.add(s.origin);
    }
  }

  const rows: FlowRow[] = [];
  for (const r of acc.values()) {
    r.netUSD = r.buyUSD - r.sellUSD;
    r.buyers = r.buyerSet.size;
    r.sellers = r.sellerSet.size;
    const { buyerSet: _b, sellerSet: _s, ...rest } = r;
    rows.push(rest);
  }
  // Ranked by gross traded value: the question the rail answers is "where is
  // the money right now", not "what has the largest imbalance".
  rows.sort((a, b) => b.buyUSD + b.sellUSD - (a.buyUSD + a.sellUSD));
  return rows;
}

// ---------------------------------------------------------------------------
// Funding edges
//
// Everything above this line is correlation. Everything below is a receipt:
// somebody actually sent something to this address. That is a categorically
// stronger claim and the UI must keep the two visually distinct.
// ---------------------------------------------------------------------------

export type TokenEdge = {
  src: string;
  dst: string;
  transfers: string | null;
  tokens: string | null;
  usdMoved: string | null;
  maxSupplyShare: string | null;
  preTradeTransfers: string | null;
  preTradeTokens: string | null;
  fromCreator: boolean | null;
  creatorTokens: string | null;
  firstAt: string | null;
};

export type NativeEdge = {
  from: string;
  to: string;
  amountETH: string | null;
  fundsFreshWallet: boolean | null;
  blockNumber: string | null;
  timestamp: string | null;
};

export type Funder = {
  address: string;
  /** ETH sent to the subject, summed. */
  ethIn: number;
  /** True if any of it landed before the subject had ever sent a transaction. */
  seededFresh: boolean;
  /** Distinct tokens moved to the subject by this address. */
  tokens: number;
  /** Largest single allocation as a share of supply, 0..1. */
  maxSupplyShare: number;
  /** Allocations that landed before the token ever traded. */
  preTradeTokens: number;
  /** This address launched at least one of the tokens it sent. */
  isCreator: boolean;
  firstAt: number | null;
};

/**
 * Collapses both edge families onto one row per counterparty, because the
 * question a trader asks is "who is behind this wallet", not "which table did
 * the evidence come from".
 *
 * Ranked by how damning the edge is, in this order: seeded the wallet from
 * empty, got tokens before the market existed, sent by the creator, size.
 */
export function buildFunders(
  tokenEdges: TokenEdge[],
  nativeEdges: NativeEdge[],
  limit = 10,
): Funder[] {
  const acc = new Map<string, Funder>();
  const get = (address: string): Funder => {
    let f = acc.get(address);
    if (!f) {
      f = {
        address,
        ethIn: 0,
        seededFresh: false,
        tokens: 0,
        maxSupplyShare: 0,
        preTradeTokens: 0,
        isCreator: false,
        firstAt: null,
      };
      acc.set(address, f);
    }
    return f;
  };

  for (const e of tokenEdges) {
    if (!e.src) continue;
    const f = get(e.src);
    f.tokens += num(e.tokens);
    f.maxSupplyShare = Math.max(f.maxSupplyShare, num(e.maxSupplyShare));
    f.preTradeTokens += num(e.preTradeTokens);
    f.isCreator = f.isCreator || Boolean(e.fromCreator);
    const at = num(e.firstAt);
    if (at > 0 && (f.firstAt === null || at < f.firstAt)) f.firstAt = at;
  }

  for (const e of nativeEdges) {
    if (!e.from) continue;
    const f = get(e.from);
    f.ethIn += num(e.amountETH);
    f.seededFresh = f.seededFresh || Boolean(e.fundsFreshWallet);
    const at = num(e.timestamp);
    if (at > 0 && (f.firstAt === null || at < f.firstAt)) f.firstAt = at;
  }

  return [...acc.values()]
    .sort(
      (a, b) =>
        Number(b.seededFresh) - Number(a.seededFresh) ||
        b.preTradeTokens - a.preTradeTokens ||
        Number(b.isCreator) - Number(a.isCreator) ||
        b.maxSupplyShare - a.maxSupplyShare ||
        b.ethIn - a.ethIn,
    )
    .slice(0, limit);
}
