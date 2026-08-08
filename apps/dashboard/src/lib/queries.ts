/**
 * Operation NAMES, not GraphQL text.
 *
 * The query text lives server-side in `api/_lib/operations.ts`, one version per
 * indexer, because Goldsky (The Graph dialect) and Envio (Hasura dialect) are
 * not interchangeable — `launches(first:, orderBy:)` vs `Launch(limit:,
 * order_by:{})`. Whichever indexer `INDEXER_PROVIDER` selects, the proxy runs
 * the right text and normalises the response into one shape, so nothing in the
 * UI knows or cares which one answered.
 *
 * These are still the same exported identifiers the app already imported, so
 * call sites are unchanged.
 */
export const HEALTH = "Health";
export const OVERVIEW_LAUNCHES = "OverviewLaunches";
export const TOP_BY_VOLUME = "TopByVolume";
export const TOP_MOVERS = "TopMovers";
export const HOT_AUCTIONS = "HotAuctions";
export const SERIAL_CREATORS = "SerialCreators";
export const CREATORS_BY_VOLUME = "CreatorsByVolume";
export const EARLIEST_CREATORS = "EarliestCreators";
export const EARLIEST_LAUNCHES = "EarliestLaunches";
export const CREATOR_DETAIL = "CreatorDetail";
export const LAUNCH_DETAIL = "LaunchDetail";
export const ALPHA_BUNDLE = "AlphaBundle";

// Backed by the materialized views in tools/sql/analytics.sql. Envio-only —
// the proxy returns `{ unavailable: true }` for these when the provider is
// Goldsky, which the UI renders as a notice instead of an error.
export const TOKEN_WINDOWS = "TokenWindows";
export const WALLET_LEADERBOARD = "WalletLeaderboard";
export const WALLET_DETAIL = "WalletDetail";
export const TOKEN_HOLDERS = "TokenHolders";
export const WALLET_PEERS = "WalletPeers";
export const WALLET_FUNDING = "WalletFunding";
