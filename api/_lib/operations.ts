/**
 * Server-side operation registry: one named operation, two dialects.
 *
 * The dashboard sends an operation NAME, never GraphQL text. That buys three
 * things at once:
 *
 *  1. Provider switching. Goldsky speaks The Graph's dialect
 *     (`launches(first:, orderBy:, orderDirection:)`) and Envio speaks Hasura's
 *     (`Launch(limit:, order_by:{})`). They are not interchangeable, so the
 *     query text has to live wherever the provider is chosen — the server.
 *  2. The proxy stops being an open GraphQL relay. Only these operations run.
 *  3. Field renames (totalBidETH -> netBidETH, clearingPrice -> clearingWord0)
 *     are made in one place instead of across a 1,400-line component.
 *
 * `normalize` reshapes each provider's response into the SINGLE shape the
 * dashboard already expects, so `App.tsx` is provider-agnostic and unchanged.
 */

export type Provider = "goldsky" | "envio";

type Op = {
  goldsky: string;
  envio: string;
  /** Envio -> the Goldsky-shaped response the UI consumes. */
  normalizeEnvio?: (d: any) => any;
  /**
   * Only set on operations that have no Goldsky equivalent, to return an empty
   * result flagged `unavailable` instead of leaking the placeholder query's
   * shape to the UI.
   */
  normalizeGoldsky?: (d: any) => any;
};

// Envio returns entity collections; Goldsky returns lowercase plurals.
const first = <T,>(a: T[] | undefined): T | null => (a && a.length ? a[0] : null);
// `Token.launch` / `Pool.launch` are lists in Envio, singular in Goldsky.
const one = (v: any) => (Array.isArray(v) ? (v.length ? v[0] : null) : (v ?? null));

const CREATOR_FIELDS = `id launchCount liveLaunchCount totalVolumeUSD firstLaunchTimestamp lastLaunchTimestamp`;

export const OPERATIONS: Record<string, Op> = {
  Health: {
    goldsky: `query Health {
      global(id:"1"){ ethPriceUSD ethPriceUpdatedAtBlock totalLaunches totalLaunchesLive
        totalLaunchesAuctioning totalAuctions totalCreators totalSwaps totalVolumeUSD totalVolumeETH }
      _meta { block { number timestamp } hasIndexingErrors }
    }`,
    envio: `query Health {
      GlobalStats(where:{id:{_eq:"1"}}, limit:1){ ethPriceUSD ethPriceUpdatedAtBlock totalLaunches
        totalLaunchesLive totalLaunchesAuctioning totalAuctions totalCreators totalSwaps
        totalVolumeUSD totalVolumeETH }
      chain_metadata { latest_processed_block block_height }
    }`,
    normalizeEnvio: (d) => {
      const m = first<any>(d.chain_metadata);
      return {
        global: first<any>(d.GlobalStats),
        _meta: {
          // Envio has no `_meta`; the equivalent liveness signal is the head it
          // has actually processed. Reported with no timestamp rather than a
          // fabricated one.
          block: { number: m?.latest_processed_block ?? 0, timestamp: null },
          hasIndexingErrors: false,
        },
      };
    },
  },

  OverviewLaunches: {
    goldsky: `query OverviewLaunches {
      launches(first:50, orderBy:createdAtTimestamp, orderDirection:desc){
        id status path createdAtBlock createdAtTimestamp hasTraded isTradeable blocksToFirstSwap
        creator { ${CREATOR_FIELDS} }
        token { id symbol name priceUSD marketCapUSD volumeUSD priceMultiple buyCount sellCount uniqueTraders }
        pool { id initialLiquidityQuote initialLiquidityUSD volumeUSD liquidity }
        auction { id netBidETH netBidUSD bidCount uniqueBidders clearingWord0 status }
      }
    }`,
    envio: `query OverviewLaunches {
      Launch(limit:50, order_by:{createdAtTimestamp:desc}){
        id status path createdAtBlock createdAtTimestamp hasTraded isTradeable blocksToFirstSwap
        creator { ${CREATOR_FIELDS} }
        token { id symbol name priceUSD marketCapUSD volumeUSD priceMultiple buyCount sellCount uniqueTraders }
        pool { id initialLiquidityQuote initialLiquidityUSD volumeUSD liquidity }
        auction { id netBidETH netBidUSD bidCount uniqueBidders clearingWord0 status }
      }
    }`,
    normalizeEnvio: (d) => ({ launches: d.Launch ?? [] }),
  },

  TopByVolume: {
    goldsky: `query TopByVolume {
      tokens(first:25, orderBy:volumeUSD, orderDirection:desc){
        id symbol name priceUSD marketCapUSD volumeUSD priceMultiple uniqueTraders buyCount sellCount firstSeenTimestamp
        creator { id launchCount liveLaunchCount totalVolumeUSD }
        launch { id status path createdAtTimestamp createdAtBlock creator { id launchCount totalVolumeUSD } }
      }
    }`,
    envio: `query TopByVolume {
      Token(limit:25, order_by:{volumeUSD:desc}){
        id symbol name priceUSD marketCapUSD volumeUSD priceMultiple uniqueTraders buyCount sellCount firstSeenTimestamp
        creator { id launchCount liveLaunchCount totalVolumeUSD }
        launch { id status path createdAtTimestamp createdAtBlock creator { id launchCount totalVolumeUSD } }
      }
    }`,
    normalizeEnvio: (d) => ({
      tokens: (d.Token ?? []).map((t: any) => ({ ...t, launch: one(t.launch) })),
    }),
  },

  TopMovers: {
    goldsky: `query TopMovers {
      tokens(first:25, where:{txCount_gt:"5"}, orderBy:priceMultiple, orderDirection:desc){
        id symbol name priceUSD initialPriceUSD priceMultiple athPriceUSD marketCapUSD volumeUSD uniqueTraders firstSeenTimestamp
        creator { id launchCount totalVolumeUSD }
        launch { id status createdAtTimestamp createdAtBlock creator { id launchCount totalVolumeUSD } }
      }
    }`,
    envio: `query TopMovers {
      Token(limit:25, where:{txCount:{_gt:"5"}}, order_by:{priceMultiple:desc}){
        id symbol name priceUSD initialPriceUSD priceMultiple athPriceUSD marketCapUSD volumeUSD uniqueTraders firstSeenTimestamp
        creator { id launchCount totalVolumeUSD }
        launch { id status createdAtTimestamp createdAtBlock creator { id launchCount totalVolumeUSD } }
      }
    }`,
    normalizeEnvio: (d) => ({
      tokens: (d.Token ?? []).map((t: any) => ({ ...t, launch: one(t.launch) })),
    }),
  },

  HotAuctions: {
    goldsky: `query HotAuctions {
      auctions(first:30, where:{status:RUNNING}, orderBy:netBidUSD, orderDirection:desc){
        id status clearingWord0 netBidETH netBidUSD bidCount exitCount uniqueBidders activeBidders lastBidAtTimestamp endBlock
        token { id symbol name priceUSD marketCapUSD }
        launch { id createdAtTimestamp creator { id launchCount totalVolumeUSD firstLaunchTimestamp } }
      }
    }`,
    envio: `query HotAuctions {
      Auction(limit:30, where:{status:{_eq:"RUNNING"}}, order_by:{netBidUSD:desc}){
        id status clearingWord0 netBidETH netBidUSD bidCount exitCount uniqueBidders activeBidders lastBidAtTimestamp endBlock
        token { id symbol name priceUSD marketCapUSD }
        launch { id createdAtTimestamp creator { id launchCount totalVolumeUSD firstLaunchTimestamp } }
      }
    }`,
    normalizeEnvio: (d) => ({
      auctions: (d.Auction ?? []).map((a: any) => ({ ...a, launch: one(a.launch) })),
    }),
  },

  SerialCreators: {
    goldsky: `query SerialCreators { creators(first:40, orderBy:launchCount, orderDirection:desc){ ${CREATOR_FIELDS} } }`,
    envio: `query SerialCreators { Creator(limit:40, order_by:{launchCount:desc}){ ${CREATOR_FIELDS} } }`,
    normalizeEnvio: (d) => ({ creators: d.Creator ?? [] }),
  },

  CreatorsByVolume: {
    goldsky: `query CreatorsByVolume { creators(first:40, orderBy:totalVolumeUSD, orderDirection:desc){ ${CREATOR_FIELDS} } }`,
    envio: `query CreatorsByVolume { Creator(limit:40, order_by:{totalVolumeUSD:desc}){ ${CREATOR_FIELDS} } }`,
    normalizeEnvio: (d) => ({ creators: d.Creator ?? [] }),
  },

  EarliestCreators: {
    goldsky: `query EarliestCreators { creators(first:40, orderBy:firstLaunchTimestamp, orderDirection:asc){ ${CREATOR_FIELDS} } }`,
    envio: `query EarliestCreators { Creator(limit:40, order_by:{firstLaunchTimestamp:asc}){ ${CREATOR_FIELDS} } }`,
    normalizeEnvio: (d) => ({ creators: d.Creator ?? [] }),
  },

  EarliestLaunches: {
    goldsky: `query EarliestLaunches {
      launches(first:30, orderBy:createdAtBlock, orderDirection:asc){
        id status path createdAtBlock createdAtTimestamp
        creator { ${CREATOR_FIELDS} }
        token { id symbol name priceUSD marketCapUSD volumeUSD }
      }
    }`,
    envio: `query EarliestLaunches {
      Launch(limit:30, order_by:{createdAtBlock:asc}){
        id status path createdAtBlock createdAtTimestamp
        creator { ${CREATOR_FIELDS} }
        token { id symbol name priceUSD marketCapUSD volumeUSD }
      }
    }`,
    normalizeEnvio: (d) => ({ launches: d.Launch ?? [] }),
  },

  CreatorDetail: {
    goldsky: `query CreatorDetail($id: ID!) {
      creator(id:$id){ ${CREATOR_FIELDS}
        launches(first:50, orderBy:createdAtTimestamp, orderDirection:desc){
          id status path createdAtBlock createdAtTimestamp hasTraded isTradeable
          token { id symbol name priceUSD marketCapUSD volumeUSD priceMultiple }
          auction { id netBidUSD bidCount uniqueBidders status }
          pool { id volumeUSD }
        }
      }
    }`,
    envio: `query CreatorDetail($id: String!) {
      Creator(where:{id:{_eq:$id}}, limit:1){ ${CREATOR_FIELDS}
        launches(limit:50, order_by:{createdAtTimestamp:desc}){
          id status path createdAtBlock createdAtTimestamp hasTraded isTradeable
          token { id symbol name priceUSD marketCapUSD volumeUSD priceMultiple }
          auction { id netBidUSD bidCount uniqueBidders status }
          pool { id volumeUSD }
        }
      }
    }`,
    normalizeEnvio: (d) => ({ creator: first<any>(d.Creator) }),
  },

  LaunchDetail: {
    goldsky: `query LaunchDetail($id: ID!) {
      launch(id:$id){
        id status path createdAtBlock createdAtTimestamp createdAtTx strategy positionRecipient
        hasTraded isTradeable poolSource blocksToFirstSwap liquidityActiveAtBlock
        creator { ${CREATOR_FIELDS} }
        token { id symbol name decimals totalSupply priceUSD marketCapUSD volumeUSD priceMultiple
                athPriceUSD buyCount sellCount uniqueTraders description website }
        pool { id fee hooks initialLiquidityQuote initialLiquidityUSD volumeUSD liquidity }
        auction { id status netBidETH netBidUSD bidCount uniqueBidders activeBidders clearingWord0 endBlock }
      }
    }`,
    envio: `query LaunchDetail($id: String!) {
      Launch(where:{id:{_eq:$id}}, limit:1){
        id status path createdAtBlock createdAtTimestamp createdAtTx strategy positionRecipient
        hasTraded isTradeable poolSource blocksToFirstSwap liquidityActiveAtBlock
        creator { ${CREATOR_FIELDS} }
        token { id symbol name decimals totalSupply priceUSD marketCapUSD volumeUSD priceMultiple
                athPriceUSD buyCount sellCount uniqueTraders description website }
        pool { id fee hooks initialLiquidityQuote initialLiquidityUSD volumeUSD liquidity }
        auction { id status netBidETH netBidUSD bidCount uniqueBidders activeBidders clearingWord0 endBlock }
      }
    }`,
    normalizeEnvio: (d) => ({ launch: first<any>(d.Launch) }),
  },

  AlphaBundle: {
    goldsky: `query AlphaBundle {
      hotAuctions: auctions(first:15, where:{status:RUNNING, bidCount_gt:"0"}, orderBy:netBidUSD, orderDirection:desc){
        id netBidETH netBidUSD bidCount uniqueBidders activeBidders exitCount lastBidAtTimestamp endBlock
        token { id symbol name }
        launch { id creator { id launchCount totalVolumeUSD } }
      }
      graduated: launches(first:15, where:{isTradeable:true, hasTraded:true}, orderBy:liquidityActiveAtTimestamp, orderDirection:desc){
        id createdAtTimestamp liquidityActiveAtTimestamp blocksToFirstSwap
        token { id symbol name priceUSD marketCapUSD volumeUSD priceMultiple buyCount sellCount uniqueTraders }
        creator { id launchCount totalVolumeUSD }
        pool { initialLiquidityQuote volumeUSD }
      }
      failed: launches(first:10, where:{status:MIGRATION_FAILED}, orderBy:updatedAtTimestamp, orderDirection:desc){
        id updatedAtTimestamp token { id symbol name } creator { id launchCount }
      }
      sniperFlow: swaps(first:40, orderBy:timestamp, orderDirection:desc){
        isBuy origin amountUSD amountETH priceUSD timestamp token { id symbol } launch { id }
      }
    }`,
    envio: `query AlphaBundle {
      hotAuctions: Auction(limit:15, where:{status:{_eq:"RUNNING"}, bidCount:{_gt:"0"}}, order_by:{netBidUSD:desc}){
        id netBidETH netBidUSD bidCount uniqueBidders activeBidders exitCount lastBidAtTimestamp endBlock
        token { id symbol name }
        launch { id creator { id launchCount totalVolumeUSD } }
      }
      graduated: Launch(limit:15, where:{isTradeable:{_eq:true}, hasTraded:{_eq:true}}, order_by:{liquidityActiveAtTimestamp:desc_nulls_last}){
        id createdAtTimestamp liquidityActiveAtTimestamp blocksToFirstSwap
        token { id symbol name priceUSD marketCapUSD volumeUSD priceMultiple buyCount sellCount uniqueTraders }
        creator { id launchCount totalVolumeUSD }
        pool { initialLiquidityQuote volumeUSD }
      }
      failed: Launch(limit:10, where:{status:{_eq:"MIGRATION_FAILED"}}, order_by:{updatedAtTimestamp:desc}){
        id updatedAtTimestamp token { id symbol name } creator { id launchCount }
      }
      sniperFlow: Swap(limit:40, order_by:{timestamp:desc}){
        isBuy origin amountUSD amountETH priceUSD timestamp token { id symbol } launch { id }
      }
    }`,
    normalizeEnvio: (d) => ({
      hotAuctions: (d.hotAuctions ?? []).map((a: any) => ({ ...a, launch: one(a.launch) })),
      graduated: d.graduated ?? [],
      failed: d.failed ?? [],
      sniperFlow: (d.sniperFlow ?? []).map((s: any) => ({ ...s, launch: one(s.launch) })),
    }),
  },

  // --------------------------------------------------------------------------
  // Derived-analytics operations.
  //
  // These read the materialized views in tools/sql/analytics.sql, which exist
  // only in the Envio Postgres. There is no Goldsky equivalent — a subgraph
  // cannot express a cross-wallet cost-basis join — so the `goldsky` text is a
  // valid query that returns an empty collection rather than a hard failure.
  // The dashboard degrades to "unavailable on this provider" instead of
  // erroring the whole page.
  // --------------------------------------------------------------------------

  TokenWindows: {
    goldsky: `query TokenWindows { tokens(first:0){ id } }`,
    envio: `query TokenWindows($limit:Int!, $orderBy:token_window_stats_order_by!) {
      token_window_stats(limit:$limit, order_by:[$orderBy]){
        id
        volume5m txns5m
        volume1h txns1h buys1h sells1h traders1h
        volume6h buyVolume6h sellVolume6h txns6h buys6h sells6h traders6h
        volume24h buyVolume24h sellVolume24h txns24h buys24h sells24h traders24h
        priceLast priceOpen5m priceOpen1h priceOpen6h priceOpen24h
        lastTradeAt
      }
    }`,
    normalizeEnvio: (d) => ({ windows: d.token_window_stats ?? [] }),
    normalizeGoldsky: () => ({ windows: [], unavailable: true }),
  },

  WalletLeaderboard: {
    goldsky: `query WalletLeaderboard { global(id:"1"){ id } }`,
    envio: `query WalletLeaderboard($limit:Int!, $minSpent:numeric!, $orderBy:wallet_pnl_order_by!) {
      wallet_pnl(limit:$limit, where:{usdSpent:{_gte:$minSpent}}, order_by:[$orderBy]){
        id wallet tokensTraded swapCount usdSpent usdReceived
        realizedPnlUSD unrealizedPnlUSD markUnrealizedPnlUSD totalPnlUSD openValueUSD
        roi winners losers winRate bestTradePnlUSD worstTradePnlUSD
        basisComplete liquidityCapped firstTradeAt lastTradeAt
      }
    }`,
    normalizeEnvio: (d) => ({ wallets: d.wallet_pnl ?? [] }),
    normalizeGoldsky: () => ({ wallets: [], unavailable: true }),
  },

  WalletDetail: {
    goldsky: `query WalletDetail { global(id:"1"){ id } }`,
    envio: `query WalletDetail($wallet:String!) {
      wallet_pnl(where:{wallet:{_eq:$wallet}}, limit:1){
        id wallet tokensTraded swapCount usdSpent usdReceived
        realizedPnlUSD unrealizedPnlUSD markUnrealizedPnlUSD totalPnlUSD openValueUSD
        roi winners losers winRate bestTradePnlUSD worstTradePnlUSD
        basisComplete liquidityCapped firstTradeAt lastTradeAt
      }
      wallet_token_pnl(where:{wallet:{_eq:$wallet}}, order_by:[{totalPnlUSD:desc}], limit:100){
        id token_id symbol name swapCount buyCount sellCount
        tokensBought tokensSold usdSpent usdReceived avgCostUSD currentPriceUSD
        holdings markValueUSD holdingsValueUSD
        realizedPnlUSD unrealizedPnlUSD markUnrealizedPnlUSD totalPnlUSD roi
        basisComplete liquidityCapped firstTradeAt lastTradeAt
      }
    }`,
    normalizeEnvio: (d) => ({
      wallet: first<any>(d.wallet_pnl),
      positions: d.wallet_token_pnl ?? [],
    }),
    normalizeGoldsky: () => ({ wallet: null, positions: [], unavailable: true }),
  },

  /**
   * Wallets that traded the same tokens as a given wallet.
   *
   * This indexer records swaps, not transfers, so a literal funding edge
   * ("A sent ETH to B") cannot be built from it — that would need the native
   * transfer stream indexed as its own entity. What it can answer is who was
   * standing in the same small pools at the same time, which for launch
   * sniping is the more useful question anyway: coordinated wallets give
   * themselves away by entering the same illiquid token within the same few
   * minutes, over and over.
   *
   * The caller passes the token ids it already holds from WalletDetail, so
   * this is one extra round trip rather than a fan-out per token. The limit is
   * deliberately generous and the ranking happens client-side, because "shares
   * 4 obscure tokens" and "shares 4 of the top 10 tokens on the chain" have to
   * be told apart by how rare each token's holder set is.
   */
  WalletPeers: {
    goldsky: `query WalletPeers { global(id:"1"){ id } }`,
    envio: `query WalletPeers($tokens:[String!]!, $wallet:String!, $limit:Int!) {
      wallet_token_pnl(
        where:{ token_id:{_in:$tokens}, wallet:{_neq:$wallet} },
        order_by:[{usdSpent:desc}],
        limit:$limit
      ){
        wallet token_id symbol usdSpent usdReceived totalPnlUSD roi
        swapCount buyCount sellCount firstTradeAt lastTradeAt
      }
    }`,
    normalizeEnvio: (d) => ({ peers: d.wallet_token_pnl ?? [] }),
    normalizeGoldsky: () => ({ peers: [], unavailable: true }),
  },

  /**
   * The funding graph for one wallet: who put the bag there.
   *
   * `funding_edge` is token movement (allocations, airdrops, creator seeds) and
   * `native_transfer` is ETH (gas and buying power). They answer different
   * questions and are returned side by side rather than merged, because "this
   * wallet was handed 4% of supply" and "this wallet was given ETH to trade
   * with" are not the same claim.
   *
   * Inbound is what matters for provenance, so `dst` / `to` are the filters.
   */
  WalletFunding: {
    goldsky: `query WalletFunding { global(id:"1"){ id } }`,
    envio: `query WalletFunding($wallet:String!, $limit:Int!) {
      funding_edge(
        where:{ dst:{_eq:$wallet} },
        order_by:[{preTradeTransfers:desc},{maxSupplyShare:desc}],
        limit:$limit
      ){
        id src dst transfers tokens usdMoved
        maxSupplyShare totalSupplyShare
        preTradeTransfers preTradeTokens
        fromCreator creatorTokens firstAt lastAt
      }
      native_transfer(
        where:{ to:{_eq:$wallet} },
        order_by:[{blockNumber:asc}],
        limit:$limit
      ){
        id from to amountETH fundsFreshWallet blockNumber timestamp
      }
      wallet_provenance(
        where:{ wallet:{_eq:$wallet}, anyPreTrade:{_eq:true} },
        order_by:[{supplyShare:desc}],
        limit:$limit
      ){
        id wallet token_id receipts senders supplyShare valueUSD
        anyPreTrade fromCreator topSender firstAt
      }
    }`,
    normalizeEnvio: (d) => ({
      tokenEdges: d.funding_edge ?? [],
      nativeEdges: d.native_transfer ?? [],
      provenance: d.wallet_provenance ?? [],
    }),
    normalizeGoldsky: () => ({
      tokenEdges: [],
      nativeEdges: [],
      provenance: [],
      unavailable: true,
    }),
  },

  TokenHolders: {
    goldsky: `query TokenHolders { global(id:"1"){ id } }`,
    envio: `query TokenHolders($token:String!, $limit:Int!) {
      wallet_token_pnl(where:{token_id:{_eq:$token}}, order_by:[{totalPnlUSD:desc}], limit:$limit){
        id wallet symbol swapCount buyCount sellCount
        usdSpent usdReceived avgCostUSD holdings holdingsValueUSD
        realizedPnlUSD unrealizedPnlUSD totalPnlUSD roi basisComplete liquidityCapped
        firstTradeAt lastTradeAt
      }
    }`,
    normalizeEnvio: (d) => ({ holders: d.wallet_token_pnl ?? [] }),
    normalizeGoldsky: () => ({ holders: [], unavailable: true }),
  },
};

export function resolveOperation(
  name: string,
  provider: Provider
): { query: string; normalize: (d: any) => any } | null {
  const op = OPERATIONS[name];
  if (!op) return null;
  const normalize =
    provider === "envio"
      ? (op.normalizeEnvio ?? ((d: any) => d))
      : (op.normalizeGoldsky ?? ((d: any) => d));
  return {
    query: provider === "envio" ? op.envio : op.goldsky,
    normalize,
  };
}

export const OPERATION_NAMES = Object.keys(OPERATIONS);
