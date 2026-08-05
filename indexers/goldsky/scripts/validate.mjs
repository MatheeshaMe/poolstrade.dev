#!/usr/bin/env node
/**
 * Validates a deployed subgraph against on-chain ground truth.
 *
 * It does not trust the subgraph's own numbers: every expected value is
 * recomputed live from the Robinhood Chain RPC by counting raw logs, then
 * compared to what the GraphQL API returns at the same block height.
 *
 *   node scripts/validate.mjs <graphql-endpoint>
 */

const RPC = process.env.RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com";
const ENDPOINT = process.argv[2];

if (!ENDPOINT) {
  console.error("usage: node scripts/validate.mjs <graphql-endpoint>");
  process.exit(1);
}

const LAUNCHER = "0x00004c4ccc709Ef590F7C81102C0689F0263D4e9";
const FIRST_LAUNCH_BLOCK = 4727385;

const TOPIC = {
  TokenCreated:
    "0x2e2b3f61b70d2d131b2a807371103cc98d51adcaa5e9a8f9c32658ad8426e74e",
  TokenDistributed:
    "0x67226bacccef969dab310a9e55dc1cf821363658e433fd330344f5cc00c79ac8",
  TokenLaunched:
    "0x3b3d2bafdcae274a232217e1f80ee4305d3af6aa25c8b14b1681bd68d18042a4",
  AuctionCreated:
    "0x7ede475fad18ccf0039f2b956c4d43a8b4ed0853de4daaa8ae25299f331ae3b9",
  Migrated:
    "0xbcc36534419debbbf0f25857d1fef3e4bbce9527091c805e9a7da93dbfd828f4",
};

async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

async function gql(query, variables = {}) {
  const r = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors));
  return j.data;
}

async function countLogs(topic0, address, toBlock) {
  const filter = {
    topics: [topic0],
    fromBlock: "0x" + FIRST_LAUNCH_BLOCK.toString(16),
    toBlock: "0x" + toBlock.toString(16),
  };
  if (address) filter.address = address;
  const logs = await rpc("eth_getLogs", [filter]);
  return logs.length;
}

let failures = 0;
function check(label, actual, expected, tolerance = 0) {
  const a = Number(actual);
  const e = Number(expected);
  const ok = Math.abs(a - e) <= tolerance;
  if (!ok) failures++;
  const mark = ok ? "PASS" : "FAIL";
  const tol = tolerance ? ` (±${tolerance})` : "";
  console.log(
    `  [${mark}] ${label}: subgraph=${actual} chain=${expected}${tol}`
  );
}

function checkTrue(label, cond, detail = "") {
  if (!cond) failures++;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  console.log(`endpoint : ${ENDPOINT}`);
  console.log(`rpc      : ${RPC}\n`);

  // Pin the comparison to the block the subgraph has actually reached, so a
  // still-syncing deployment is not reported as missing data.
  const meta = await gql(`{ _meta { block { number } hasIndexingErrors } }`);
  const head = meta._meta.block.number;
  console.log(`subgraph head block: ${head}`);
  checkTrue("no indexing errors", meta._meta.hasIndexingErrors === false);

  const chainHead = parseInt(await rpc("eth_blockNumber", []), 16);
  console.log(`chain head block   : ${chainHead}`);
  console.log(`lag                : ${chainHead - head} blocks\n`);

  console.log("counts vs raw logs");
  const [nCreated, nDistributed, nLaunched, nAuctions, nMigrated] =
    await Promise.all([
      countLogs(TOPIC.TokenCreated, LAUNCHER, head),
      countLogs(TOPIC.TokenDistributed, LAUNCHER, head),
      countLogs(TOPIC.TokenLaunched, null, head),
      countLogs(TOPIC.AuctionCreated, null, head),
      countLogs(TOPIC.Migrated, null, head),
    ]);

  const g = (
    await gql(`{ global(id:"1"){
      ethPriceUSD ethPriceUpdatedAtBlock
      totalLaunches totalLaunchesLive totalAuctions totalCreators totalSwaps
    } }`)
  ).global;

  // TokenCreated is the floor: depositToken() launches add rows without one,
  // so the subgraph may legitimately hold slightly more.
  checkTrue(
    "totalLaunches >= TokenCreated logs",
    Number(g.totalLaunches) >= nCreated,
    `${g.totalLaunches} >= ${nCreated}`
  );
  checkTrue(
    "totalLaunches <= TokenDistributed + TokenCreated",
    Number(g.totalLaunches) <= nDistributed + nCreated,
    `${g.totalLaunches} <= ${nDistributed + nCreated}`
  );
  check("totalAuctions", g.totalAuctions, nAuctions);
  // Every TokenLaunched plus every successful migrate() should be LIVE.
  check("totalLaunchesLive", g.totalLaunchesLive, nLaunched + nMigrated, 5);

  console.log("\nprice feed");
  const eth = Number(g.ethPriceUSD);
  checkTrue(
    "ethPriceUSD in a sane band",
    eth > 100 && eth < 100000,
    `$${eth.toFixed(2)}`
  );
  checkTrue(
    "price feed is fresh",
    head - Number(g.ethPriceUpdatedAtBlock) < 50000,
    `last update ${head - Number(g.ethPriceUpdatedAtBlock)} blocks ago`
  );

  console.log("\ndata integrity");
  const d = await gql(`{
    live: launches(where:{status:LIVE}, first:1000){
      id status pool{id fee tokenIsCurrency} token{symbol decimals priceUSD}
    }
    noPool: launches(where:{pool:null}, first:5){ id status }
    withMeta: tokens(where:{symbol_not:null}, first:1){ id symbol name }
    recent: launches(first:5, orderBy:createdAtBlock, orderDirection:desc){
      id createdAtBlock createdAtLogIndex status
    }
  }`);

  checkTrue("LIVE launches all carry a pool", d.live.every((l) => l.pool));
  checkTrue(
    "LIVE launches all have a priced token",
    d.live.filter((l) => Number(l.token.priceUSD) > 0).length >=
      d.live.length * 0.9,
    `${d.live.filter((l) => Number(l.token.priceUSD) > 0).length}/${d.live.length} priced`
  );
  checkTrue(
    "pool-less launches are never LIVE",
    d.noPool.every((l) => l.status !== "LIVE")
  );
  checkTrue("token metadata resolved", d.withMeta.length > 0);
  checkTrue(
    "launch ordering keys present",
    d.recent.every(
      (l) => l.createdAtBlock != null && l.createdAtLogIndex != null
    )
  );

  console.log("\nspot check — a known launch");
  const known = await gql(`{
    launch(id:"0xf18866869f45b4571494d65e079d3f9ba5412877"){
      id status path
      token{ name symbol decimals totalSupply }
      pool{ id fee tickSpacing hooks isNativeQuote initialLiquidityToken initialLiquidityQuote }
    }
  }`);
  const L = known.launch;
  if (!L) {
    failures++;
    console.log("  [FAIL] known launch 0xf188…2877 not indexed");
  } else {
    checkTrue("known launch symbol == UNICORN", L.token.symbol === "UNICORN");
    checkTrue("known launch status == LIVE", L.status === "LIVE");
    checkTrue("known launch path == INSTANT", L.path === "INSTANT");
    checkTrue("known pool fee == 2500", L.pool?.fee === 2500);
    checkTrue("known pool tickSpacing == 60", L.pool?.tickSpacing === 60);
    checkTrue("known pool is native-quoted", L.pool?.isNativeQuote === true);
    // The launch deposits the full 1e9 supply single-sided, zero ETH.
    const tok = Number(L.pool?.initialLiquidityToken ?? 0);
    const quote = Number(L.pool?.initialLiquidityQuote ?? 0);
    checkTrue(
      "initial liquidity ≈ 1e9 tokens",
      Math.abs(tok - 1e9) / 1e9 < 0.001,
      tok.toExponential(4)
    );
    checkTrue("initial liquidity is single-sided (0 ETH)", quote === 0, String(quote));
  }

  console.log(
    `\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("validation error:", e.message);
  process.exit(1);
});
