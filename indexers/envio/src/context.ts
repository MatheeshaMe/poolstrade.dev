import type {
  Auction,
  AuctionBidder,
  Bid,
  Creator,
  GlobalStats,
  Launch,
  LaunchEvent,
  LaunchpadDayData,
  Pool,
  Swap,
  Token,
  TokenHourData,
  TokenTrader,
  TokenTransfer,
  NativeTransfer,
} from "envio";

/**
 * Structural type for the handler context.
 *
 * Envio types `context` per handler but does not export the type by name, so
 * shared helpers declare the surface they actually use. The entity types
 * themselves are imported from `envio`, so a schema change still breaks
 * compilation here rather than silently drifting.
 */
type Store<T> = {
  get(id: string): Promise<T | undefined>;
  set(entity: T): void;
};

export type Ctx = {
  // Named GlobalStats, not Global: `envio` reserves the identifier `Global`
  // for its own module-augmentation anchor (`export interface Global {}`), so
  // an entity by that name resolves to the empty interface and every field
  // access fails to compile. The subgraph's equivalent entity is `Global`.
  GlobalStats: Store<GlobalStats>;
  Launch: Store<Launch>;
  Token: Store<Token>;
  Creator: Store<Creator>;
  Pool: Store<Pool>;
  Auction: Store<Auction>;
  Bid: Store<Bid>;
  AuctionBidder: Store<AuctionBidder>;
  Swap: Store<Swap>;
  TokenTrader: Store<TokenTrader>;
  TokenTransfer: Store<TokenTransfer>;
  NativeTransfer: Store<NativeTransfer>;
  LaunchEvent: Store<LaunchEvent>;
  LaunchpadDayData: Store<LaunchpadDayData>;
  TokenHourData: Store<TokenHourData>;
  effect: <I, O>(effect: unknown, input: I) => Promise<O>;
  isPreload: boolean;
  log: {
    info(message: string): void;
    warn(message: string): void;
    error(message: string, error?: unknown): void;
  };
};

/** The per-event facts every helper needs, normalised once at the call site. */
export type Meta = {
  block: bigint;
  timestamp: bigint;
  txHash: string;
  logIndex: bigint;
  /** tx.from — the actual launcher. Never UERC20.creator(). */
  origin: string;
  /** Contract that emitted the log. */
  emitter: string;
};
