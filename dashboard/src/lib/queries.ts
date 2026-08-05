export const HEALTH = /* GraphQL */ `
  query Health {
    global(id: "1") {
      ethPriceUSD
      ethPriceUpdatedAtBlock
      totalLaunches
      totalLaunchesLive
      totalLaunchesAuctioning
      totalAuctions
      totalCreators
      totalSwaps
      totalVolumeUSD
      totalVolumeETH
    }
    _meta {
      block { number timestamp }
      hasIndexingErrors
    }
  }
`;

export const OVERVIEW_LAUNCHES = /* GraphQL */ `
  query OverviewLaunches {
    launches(first: 50, orderBy: createdAtTimestamp, orderDirection: desc) {
      id
      status
      path
      createdAtBlock
      createdAtTimestamp
      hasTraded
      blocksToFirstSwap
      creator {
        id
        launchCount
        liveLaunchCount
        totalVolumeUSD
        firstLaunchTimestamp
        lastLaunchTimestamp
      }
      token {
        id
        symbol
        name
        priceUSD
        marketCapUSD
        volumeUSD
        priceMultiple
        buyCount
        sellCount
        uniqueTraders
      }
      pool {
        id
        initialLiquidityQuote
        initialLiquidityUSD
        volumeUSD
        liquidity
      }
      auction {
        id
        totalBidETH
        totalBidUSD
        bidCount
        uniqueBidders
        clearingPrice
        status
      }
    }
  }
`;

export const TOP_BY_VOLUME = /* GraphQL */ `
  query TopByVolume {
    tokens(first: 25, orderBy: volumeUSD, orderDirection: desc) {
      id
      symbol
      name
      priceUSD
      marketCapUSD
      volumeUSD
      priceMultiple
      uniqueTraders
      buyCount
      sellCount
      firstSeenTimestamp
      creator { id launchCount liveLaunchCount totalVolumeUSD }
      launch {
        id
        status
        path
        createdAtTimestamp
        createdAtBlock
        creator { id launchCount totalVolumeUSD }
      }
    }
  }
`;

export const TOP_MOVERS = /* GraphQL */ `
  query TopMovers {
    tokens(
      first: 25
      where: { txCount_gt: "5" }
      orderBy: priceMultiple
      orderDirection: desc
    ) {
      id
      symbol
      name
      priceUSD
      initialPriceUSD
      priceMultiple
      athPriceUSD
      marketCapUSD
      volumeUSD
      uniqueTraders
      firstSeenTimestamp
      creator { id launchCount totalVolumeUSD }
      launch {
        id
        status
        createdAtTimestamp
        createdAtBlock
        creator { id launchCount totalVolumeUSD }
      }
    }
  }
`;

export const HOT_AUCTIONS = /* GraphQL */ `
  query HotAuctions {
    auctions(
      first: 30
      where: { status: RUNNING }
      orderBy: totalBidUSD
      orderDirection: desc
    ) {
      id
      status
      clearingPrice
      totalBidETH
      totalBidUSD
      bidCount
      exitCount
      uniqueBidders
      lastBidAtTimestamp
      token { id symbol name priceUSD marketCapUSD }
      launch {
        id
        createdAtTimestamp
        creator { id launchCount totalVolumeUSD firstLaunchTimestamp }
      }
    }
  }
`;

export const SERIAL_CREATORS = /* GraphQL */ `
  query SerialCreators {
    creators(first: 40, orderBy: launchCount, orderDirection: desc) {
      id
      launchCount
      liveLaunchCount
      totalVolumeUSD
      firstLaunchTimestamp
      lastLaunchTimestamp
    }
  }
`;

export const CREATORS_BY_VOLUME = /* GraphQL */ `
  query CreatorsByVolume {
    creators(first: 40, orderBy: totalVolumeUSD, orderDirection: desc) {
      id
      launchCount
      liveLaunchCount
      totalVolumeUSD
      firstLaunchTimestamp
      lastLaunchTimestamp
    }
  }
`;

export const EARLIEST_CREATORS = /* GraphQL */ `
  query EarliestCreators {
    creators(first: 40, orderBy: firstLaunchTimestamp, orderDirection: asc) {
      id
      launchCount
      liveLaunchCount
      totalVolumeUSD
      firstLaunchTimestamp
      lastLaunchTimestamp
    }
  }
`;

export const EARLIEST_LAUNCHES = /* GraphQL */ `
  query EarliestLaunches {
    launches(first: 30, orderBy: createdAtBlock, orderDirection: asc) {
      id
      status
      path
      createdAtBlock
      createdAtTimestamp
      creator {
        id
        launchCount
        liveLaunchCount
        totalVolumeUSD
        firstLaunchTimestamp
      }
      token {
        id
        symbol
        name
        priceUSD
        marketCapUSD
        volumeUSD
      }
    }
  }
`;

export const CREATOR_DETAIL = /* GraphQL */ `
  query CreatorDetail($id: ID!) {
    creator(id: $id) {
      id
      launchCount
      liveLaunchCount
      totalVolumeUSD
      firstLaunchTimestamp
      lastLaunchTimestamp
      launches(first: 50, orderBy: createdAtTimestamp, orderDirection: desc) {
        id
        status
        path
        createdAtBlock
        createdAtTimestamp
        hasTraded
        token {
          id
          symbol
          name
          priceUSD
          marketCapUSD
          volumeUSD
          priceMultiple
        }
        auction { id totalBidUSD bidCount uniqueBidders status }
        pool { id volumeUSD }
      }
    }
  }
`;

export const LAUNCH_DETAIL = /* GraphQL */ `
  query LaunchDetail($id: ID!) {
    launch(id: $id) {
      id
      status
      path
      createdAtBlock
      createdAtTimestamp
      createdAtTx
      strategy
      positionRecipient
      hasTraded
      blocksToFirstSwap
      liquidityActiveAtBlock
      creator {
        id
        launchCount
        liveLaunchCount
        totalVolumeUSD
        firstLaunchTimestamp
        lastLaunchTimestamp
      }
      token {
        id
        symbol
        name
        decimals
        totalSupply
        priceUSD
        marketCapUSD
        volumeUSD
        priceMultiple
        athPriceUSD
        buyCount
        sellCount
        uniqueTraders
        description
        website
      }
      pool {
        id
        fee
        hooks
        initialLiquidityQuote
        initialLiquidityUSD
        volumeUSD
        liquidity
      }
      auction {
        id
        status
        totalBidETH
        totalBidUSD
        bidCount
        uniqueBidders
        clearingPrice
      }
    }
  }
`;

export const ALPHA_BUNDLE = /* GraphQL */ `
  query AlphaBundle {
    hotAuctions: auctions(
      first: 15
      where: { status: RUNNING, bidCount_gt: "0" }
      orderBy: totalBidUSD
      orderDirection: desc
    ) {
      id
      totalBidETH
      totalBidUSD
      bidCount
      uniqueBidders
      exitCount
      lastBidAtTimestamp
      token { id symbol name }
      launch { id creator { id launchCount totalVolumeUSD } }
    }
    graduated: launches(
      first: 15
      where: { status: LIVE, hasTraded: true }
      orderBy: liquidityActiveAtTimestamp
      orderDirection: desc
    ) {
      id
      createdAtTimestamp
      liquidityActiveAtTimestamp
      blocksToFirstSwap
      token {
        id
        symbol
        name
        priceUSD
        marketCapUSD
        volumeUSD
        priceMultiple
        buyCount
        sellCount
        uniqueTraders
      }
      creator { id launchCount totalVolumeUSD }
      pool { initialLiquidityQuote volumeUSD }
    }
    failed: launches(
      first: 10
      where: { status: MIGRATION_FAILED }
      orderBy: updatedAtTimestamp
      orderDirection: desc
    ) {
      id
      updatedAtTimestamp
      token { id symbol name }
      creator { id launchCount }
    }
    sniperFlow: swaps(first: 40, orderBy: timestamp, orderDirection: desc) {
      isBuy
      origin
      amountUSD
      amountETH
      priceUSD
      timestamp
      token { id symbol }
      launch { id }
    }
  }
`;
