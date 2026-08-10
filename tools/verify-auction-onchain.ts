#!/usr/bin/env node
// @ts-nocheck
/**
 * Third-source verification of auction demand.
 *
 * Two indexers agreeing is not evidence of correctness. Both previously agreed
 * that a 61-bid auction had `totalBidAmount = 0`, because both faithfully
 * implemented the same wrong unit interpretation. `crosscheck.ts` detects
 * *implementation* divergence and is structurally blind to *specification*
 * error — which was the entire bug.
 *
 * So this recomputes demand from raw chain logs, independently of both, and
 * diffs. It also asserts the free internal invariants that need no second
 * source at all.
 *
 * Usage: node tools/verify-auction-onchain.ts [envioUrl] [sampleSize]
 */

const ENVIO = process.argv[2] || process.env.ENVIO_URL || "http://localhost:8080/v1/graphql";
const SAMPLE = Number(process.argv[3] || 12);
const RPC = process.env.RPC_URL || "https://rpc.mainnet.chain.robinhood.com";

// keccak256("BidSubmitted(uint256,address,uint256,uint128)") etc.
const T_SUBMIT = "0x650baad5cd8ca09b8f580be220fa04ce2ba905a041f764b6a3fe2c848eb70540";

let failures = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const fail = (m) => {
  failures++;
  console.log(`  FAIL  ${m}`);
};

async function gql(query) {
  const r = await fetch(ENVIO, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 300));
  return j.data;
}

async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

const word = (data, i) => BigInt("0x" + data.slice(2).slice(i * 64, (i + 1) * 64));

async function main() {
  console.log(`\nThird-source auction verification\n  envio: ${ENVIO}\n  rpc:   ${RPC}\n`);

  const meta = await gql(`{ chain_metadata { latest_processed_block block_height } }`);
  const head = meta.chain_metadata[0];
  console.log(
    `Indexer at ${head.latest_processed_block.toLocaleString()} / ${head.block_height.toLocaleString()}\n`
  );

  // ---- internal invariants: no second source needed -----------------------
  console.log("Internal invariants");

  const bad = await gql(
    `{ Auction(where: {underflowCount: {_gt: "0"}}, limit: 5) { id underflowCount } }`
  );
  if (bad.Auction.length === 0) {
    ok("underflowCount == 0 across all auctions (unit interpretation holds)");
  } else {
    fail(
      `${bad.Auction.length}+ auctions clamped a negative net — units are wrong again: ` +
        bad.Auction.map((a) => a.id).join(", ")
    );
  }

  const neg = await gql(`{ Auction(where: {netBidWei: {_lt: "0"}}, limit: 1) { id } }`);
  if (neg.Auction.length === 0) ok("no negative netBidWei");
  else fail(`negative netBidWei on ${neg.Auction[0].id}`);

  // ---- per-auction reconciliation ----------------------------------------
  console.log("\nPer-auction reconciliation (DB aggregate vs DB bid rows vs raw chain logs)");

  const { Auction: sample } = await gql(`{
    Auction(where: {bidCount: {_gt: "2"}}, order_by: {bidCount: desc}, limit: ${SAMPLE}) {
      id createdAtBlock lastActivityAtBlock
      grossBidWei exitedBidWei netBidWei bidCount exitCount claimCount
      uniqueBidders activeBidders totalTokensClaimed endBlock
    }
  }`);

  if (sample.length === 0) {
    console.log("  skip  no auctions with bids indexed yet");
    console.log(`\n${failures === 0 ? "PASS" : `FAIL (${failures})`}`);
    process.exit(failures === 0 ? 0 : 1);
  }

  let checked = 0;
  for (const a of sample) {
    // (a) recompute from our own Bid rows
    const rows = [];
    let last = "";
    for (;;) {
      const page = await gql(`{
        Bid(where: {auction_id: {_eq: "${a.id}"}, id: {_gt: "${last}"}},
            order_by: {id: asc}, limit: 1000) {
          id kind shares refund tokensClaimed quoteDelta bidder
        }
      }`);
      rows.push(...page.Bid);
      if (page.Bid.length < 1000) break;
      last = page.Bid[page.Bid.length - 1].id;
    }

    const sum = (f) => rows.reduce((t, r) => t + BigInt(r[f]), 0n);
    const gross = sum("shares");
    const exited = sum("refund");
    const claimed = sum("tokensClaimed");
    const delta = sum("quoteDelta");
    const submits = rows.filter((r) => r.kind === "SUBMITTED").length;

    if (BigInt(a.grossBidWei) !== gross)
      fail(`${a.id} grossBidWei ${a.grossBidWei} != Σ shares ${gross}`);
    else if (BigInt(a.exitedBidWei) !== exited)
      fail(`${a.id} exitedBidWei ${a.exitedBidWei} != Σ refund ${exited}`);
    else if (BigInt(a.totalTokensClaimed) !== claimed)
      fail(`${a.id} totalTokensClaimed != Σ tokensClaimed`);
    else if (BigInt(a.netBidWei) !== gross - exited)
      fail(`${a.id} netBidWei != gross - exited`);
    else if (delta !== gross - exited)
      fail(`${a.id} Σ quoteDelta ${delta} != gross - exited ${gross - exited}`);
    else if (BigInt(a.bidCount) !== BigInt(submits))
      fail(`${a.id} bidCount ${a.bidCount} != SUBMITTED rows ${submits}`);
    else checked++;
  }
  if (checked === sample.length)
    ok(`${checked} auctions: aggregates reconcile exactly with their own Bid rows`);

  // (b) third source — recompute gross from raw chain logs for the top auction
  const top = sample[0];
  const toBlock = "0x" + BigInt(head.latest_processed_block).toString(16);
  const logs = await rpc("eth_getLogs", [
    {
      address: top.id,
      topics: [T_SUBMIT],
      fromBlock: "0x" + BigInt(top.createdAtBlock).toString(16),
      toBlock,
    },
  ]);
  const chainGross = logs.reduce((t, l) => t + word(l.data, 1), 0n); // shares
  if (chainGross === BigInt(top.grossBidWei)) {
    ok(
      `${top.id}: grossBidWei matches raw eth_getLogs across ${logs.length} BidSubmitted logs (${
        Number(chainGross) / 1e18
      } ETH)`
    );
  } else {
    fail(
      `${top.id}: DB grossBidWei ${top.grossBidWei} != chain Σ shares ${chainGross} over ${logs.length} logs`
    );
  }

  // (c) the schedule decode, against observed migration timing
  const withEnd = sample.filter((a) => a.endBlock);
  if (withEnd.length) {
    const deltas = withEnd.map((a) => Number(BigInt(a.endBlock) - BigInt(a.createdAtBlock)));
    const inBand = deltas.filter((d) => d > 0 && d < 100000).length;
    if (inBand === deltas.length)
      ok(`endBlock decoded for ${withEnd.length}/${sample.length} auctions, all in a sane band`);
    else fail(`endBlock out of band for ${deltas.length - inBand} auctions`);
  } else {
    console.log("  skip  no endBlock decoded in sample (configData layout may differ)");
  }

  console.log(`\n${failures === 0 ? "PASS" : `FAIL — ${failures} check(s)`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(`\nERROR: ${e.message}`);
  process.exit(2);
});
