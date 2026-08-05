# On-chain findings — Uniswap Launchpad on Robinhood Chain

Every fact here was read from the chain, not from documentation. Snapshot taken
at chain head ~27,828,137 (2026-08-05). Reproduce any of it with
`research/rpc.py` plus the topics listed below.

- RPC: `https://rpc.mainnet.chain.robinhood.com`
- Explorer (Blockscout, verified-source API): `https://robinhoodchain.blockscout.com`
- Chain id 4663 (`eth_chainId` → `0x1237`), Arbitrum Orbit, ETH gas, ~10 blocks/sec
- Goldsky network slug: `robinhood-mainnet`

## Addresses

| contract | address | verified | how found |
| --- | --- | --- | --- |
| LiquidityLauncher | `0x00004c4ccc709Ef590F7C81102C0689F0263D4e9` | yes | given |
| PoolManager (v4) | `0x8366a39CC670B4001A1121B8F6A443A643e40951` | yes | logs of a launch tx |
| PositionManager | `0x58daec3116aae6D93017bAAea7749052E8a04fA7` | yes | logs of a launch tx |
| UERC20Factory | `0x000000e200088D55C39a11F609E5F667729ad49b` | yes | logs of a launch tx |
| CCA Factory | `0x000000001F26a0044BaA66024e7b6599c61963F8` | yes | Uniswap deployments doc + logs |
| LBPStrategy v3.1.0 | `0x05d552391067389EE44fec3924157ed33F976000` | yes | deployments doc; 587 uses |
| TokenSplitter | `0x8B7DCeb5639DB986FCf86606C74e6300C40FE3cd` | yes | 120 uses |
| WETH | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` | — | 366k holders |
| USDG (Global Dollar, 6dp) | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` | — | 46k holders, price oracle |

Launcher deployed at block **3338007** (2026-07-06). First `TokenCreated` at
block **4727385** (2026-07-08T22:48:07Z) — the correct `startBlock`.

## Event topics

| event | topic0 |
| --- | --- |
| `LiquidityLauncher.TokenCreated(address)` | `0x2e2b3f61b70d2d131b2a807371103cc98d51adcaa5e9a8f9c32658ad8426e74e` |
| `LiquidityLauncher.TokenDistributed(address,address,uint256)` | `0x67226bacccef969dab310a9e55dc1cf821363658e433fd330344f5cc00c79ac8` |
| `UERC20Factory.TokenCreated(address,(string,string,string,bytes))` | `0x4ef8284ecf42d4cd19686572ffd87f630858c82398911e776cb831de35eddbf4` |
| `Strategy.TokenLaunched(bytes32,address,address,PoolKey)` | `0x3b3d2bafdcae274a232217e1f80ee4305d3af6aa25c8b14b1681bd68d18042a4` |
| `Strategy.DistributionInitialized(address,address,uint256)` | `0x0afd26d7f0833a451173acef122d058906aa7708ceb6f67ea7471a649d88b44b` |
| `Strategy.Migrated(address,PoolKey,uint160,bytes)` | `0xbcc36534419debbbf0f25857d1fef3e4bbce9527091c805e9a7da93dbfd828f4` |
| `Strategy.MigrationFailed(address,bytes)` | `0x68b0b16b3bdd5fa8045913c6519a56054f9ffabcc9d3ef1d71520fc0b61f1e15` |
| `CCAFactory.AuctionCreated(address,address,uint256,bytes)` | `0x7ede475fad18ccf0039f2b956c4d43a8b4ed0853de4daaa8ae25299f331ae3b9` |
| `Auction.BidSubmitted(uint256,address,uint256,uint128)` | `0x650baad5cd8ca09b8f580be220fa04ce2ba905a041f764b6a3fe2c848eb70540` |
| `Auction.BidExited(uint256,address,uint256,uint256)` | `0x054fe6469466a0b4d2a6ae4b100e5f9c494c958f04b4000f44d470088dd97930` |
| `Auction.TokensClaimed(uint256,address,uint256)` | `0x880f2ef2613b092f1a0a819f294155c98667eb294b7e6bf7a3810278142c1a1c` |
| `Auction.ClearingPriceUpdated(uint256,uint256)` | `0x30adbe996d7a69a21fdebcc1f8a46270bf6c22d505a7d872c1ab4767aa707609` |
| `PoolManager.Initialize(...)` | `0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438` |
| `PoolManager.Swap(...)` | `0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f` |
| `PoolManager.ModifyLiquidity(...)` | `0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec` |

`TokenLaunched` and the auction events came from unverified contracts. Topics
were resolved against `api.openchain.xyz` and cross-checked against the raw log
shape (topic count and data-word count) before being written into an ABI.

## Counts (first launch block → head)

| thing | count |
| --- | --- |
| launches (`TokenCreated`) | 1,371 |
| distributions | 1,486 |
| distinct strategy contracts | **17** |
| `TokenLaunched` (instant path) | 828, from 11 strategy contracts |
| auctions created | 606, from **3** factory contracts |
| `Migrated` / `MigrationFailed` | 133 / 17 |
| distinct token factories | **3** |
| PoolManager `Swap` (chain-wide) | ~36,000,000 |

## Verifications performed

**Launch transaction decoded in full.** Tx
`0xe04f8591e4712e8b23ff53d925cbfaf610f0005bb20db0922d052edc24c1ddaa`, 17 logs,
showing token creation → pool init → liquidity → `TokenLaunched` →
`TokenDistributed` all inside one transaction.

**`Migrated`'s indexed `PoolKey` is the poolId.** Took topic2 of a real
`Migrated` log (`0xc38ad275…da901`) and queried `PoolManager.Initialize` filtered
on it as poolId: exactly 1 match, at the same block (8780488). Holds because
`PoolId.toId(key) == keccak256(abi.encode(key))`, which is also what Solidity
puts in the topic for an indexed struct.

**`Migrated.initializer` is always the auction contract.** All 133 `Migrated`
and all 17 `MigrationFailed` initializers appear in the set of 606
`AuctionCreated` auction addresses. This is the only link from a migration back
to its token.

**ETH/USD math.** ETH/USDG fee-100 pool, `sqrtPriceX96 =
3425427624972252341784649`, decimals (18, 6):
`(sqrt/2^96)^2 × 10^12` = **1869.26**. Explorer quoted 1869.87 independently.

**Liquidity reconstruction.** UNICORN launch, `liquidityDelta =
50049157697948256025510` over `[-208980, 198060]` at the init price →
`amount0 = 0`, `amount1 = 999999999.99999999999999976…`. The transaction moved
exactly 1e9 tokens and 0 ETH into the PoolManager.

**Swap sign convention.** Real trades in the UNICORN pool:
`amount0 = -0.100000 ETH`, `amount1 = +38,296,624 tokens` (buy);
`amount0 = +0.257186`, `amount1 = -84,029,835` (sell). Confirms v4 emits the
swapper's `BalanceDelta` — positive means the swapper receives.

**`creator()` is useless for attribution.** `eth_call creator()` on token
`0xf18866869F45b4571494D65E079D3f9Ba5412877` returns
`0x00004c4ccc709ef590f7c81102c0689f0263d4e9` — the launcher. The transaction
sender was `0xbfe1b266e9a8e51f0deb19c8f59326f9bac23dfd`, who also received the
LP position NFT.

**Stablecoin impostors.** Searching the explorer for "USDC" returns tokens named
"United States Dump Coin" and "United States Debt Coin" at vanity addresses
ending `7777`, alongside several claiming "USD Coin". Symbol-based stablecoin
resolution is unsafe on this chain; the price feed is pinned by poolId instead.

## Reference pools for ETH/USD

Both native-ETH / USDG, hooks `0x0`:

| poolId | fee | swaps in 400k blocks |
| --- | --- | --- |
| `0x24107d152f14a76d292123265ae3f3c71f863fc2f4ef7ba49d64e78d28ea379e` | 100 | 4,416 |
| `0x387bf619da4d3fb62bb276482693dba1b9b3520f573cabdfe033384a24125982` | 500 | 1,447 |

Roughly one trade every 90 blocks (~9s) in the fee-100 pool, so the feed
populates within seconds of `startBlock`.
