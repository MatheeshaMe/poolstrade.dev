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
};

export function resolveOperation(
  name: string,
  provider: Provider
): { query: string; normalize: (d: any) => any } | null {
  const op = OPERATIONS[name];
  if (!op) return null;
  return {
    query: provider === "envio" ? op.envio : op.goldsky,
    normalize: provider === "envio" && op.normalizeEnvio ? op.normalizeEnvio : (d) => d,
  };
}

export const OPERATION_NAMES = Object.keys(OPERATIONS);
