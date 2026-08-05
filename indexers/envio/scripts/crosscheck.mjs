#!/usr/bin/env node
/**
 * Diff the Envio indexer against the Goldsky subgraph.
 *
 * Two independent implementations of one dataset are only worth the cost if
 * something actually compares them. This does, and exits non-zero on any
 * disagreement, so it drops straight into CI.
 *
 * The hard part is that "current state" is a function of how far each indexer
 * has synced: a launch that is AUCTIONING at block 6M may be LIVE at block 20M.
 * Comparing the two at different heights would report differences that are not
 * bugs. So this compares only rows that are *settled* in both: entities whose
 * last mutation happened at or before B = min(head_goldsky, head_envio). Any
 * row still mutating after B is excluded from the field-level diff and counted
 * separately.
 *
 * Usage:
 *   node scripts/crosscheck.mjs [goldskyUrl] [envioUrl]
 * Env:
 *   GOLDSKY_URL, ENVIO_URL
 */

const GOLDSKY =
  process.argv[2] ||
  process.env.GOLDSKY_URL ||
  "https://api.goldsky.com/api/public/project_cmkhx22ya8s0i01uv11ud2p56/subgraphs/uniswap-launchpad-rh/live/gn";
const ENVIO =
  process.argv[3] || process.env.ENVIO_URL || "http://localhost:8080/v1/graphql";

let failures = 0;
const fail = (msg) => {
  failures++;
  console.log(`  FAIL  ${msg}`);
};
const ok = (msg) => console.log(`  ok    ${msg}`);

async function gql(url, query, variables = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors) {
    throw new Error(`${url} -> ${JSON.stringify(json.errors).slice(0, 400)}`);
  }
  return json.data;
}

/** Goldsky caps page size at 1000; walk by id so deep pages stay cheap. */
async function goldskyAll(entity, fields, whereExtra = "") {
  const out = [];
  let last = "";
  for (;;) {
    const where = `where: { id_gt: ${JSON.stringify(last)}${whereExtra} }`;
    const q = `{ ${entity}(first: 1000, orderBy: id, orderDirection: asc, ${where}) { ${fields} } }`;
    const page = (await gql(GOLDSKY, q))[entity];
    out.push(...page);
    if (page.length < 1000) break;
    last = page[page.length - 1].id;
  }
  return out;
}

async function envioAll(entity, fields, whereExtra = "") {
  const out = [];
  let last = "";
  for (;;) {
    const where = `where: { id: { _gt: ${JSON.stringify(last)} }${whereExtra} }`;
    const q = `{ ${entity}(limit: 1000, order_by: { id: asc }, ${where}) { ${fields} } }`;
    const page = (await gql(ENVIO, q))[entity];
    out.push(...page);
    if (page.length < 1000) break;
    last = page[page.length - 1].id;
  }
  return out;
}

const norm = (v) => (v === null || v === undefined ? null : String(v).toLowerCase());

async function main() {
  console.log("Crosscheck: Goldsky subgraph vs Envio HyperIndex\n");
  console.log(`  goldsky: ${GOLDSKY}`);
  console.log(`  envio:   ${ENVIO}\n`);

  // ---- sync heights -------------------------------------------------------
  // Reachability first, so an indexer that simply is not running produces an
  // instruction rather than a raw "fetch failed".
  const gMeta = await gql(
    GOLDSKY,
    `{ _meta { block { number } hasIndexingErrors } }`
  ).catch((e) => {
    throw new Error(
      `Goldsky endpoint unreachable.\n  ${e.message}\n  Pass a different URL as argv[1] or set GOLDSKY_URL.`
    );
  });

  const eMeta = await gql(
    ENVIO,
    `{ chain_metadata { latest_processed_block block_height } }`
  ).catch((e) => {
    throw new Error(
      `Envio endpoint unreachable at ${ENVIO}.\n  ${e.message}\n` +
        `  Start it with:  npm run envio:dev\n` +
        `  Or point elsewhere with ENVIO_URL / argv[2].`
    );
  });

  if (!eMeta.chain_metadata?.length) {
    throw new Error(
      "Envio is up but has not indexed anything yet — chain_metadata is empty.\n" +
        "  Give `npm run envio:dev` a moment to start, then re-run."
    );
  }

  const gHead = gMeta._meta.block.number;
  const eHead = eMeta.chain_metadata[0].latest_processed_block;
  const chainHead = eMeta.chain_metadata[0].block_height;
  const B = Math.min(gHead, eHead);

  console.log(`Heads: goldsky ${gHead}, envio ${eHead}, chain ${chainHead}`);
  console.log(`Comparing settled rows at or before block ${B}\n`);

  if (gMeta._meta.hasIndexingErrors) fail("goldsky reports hasIndexingErrors");
  if (B < 5_000_000) {
    console.log("  NOTE  one side is barely synced; diff will be thin.\n");
  }

  // ---- launches -----------------------------------------------------------
  console.log("Launches");
  const gLaunches = await goldskyAll(
    "launches",
    "id status path creator { id } strategy createdAtBlock createdAtTx distributedAmount pool { id } hasTraded updatedAtBlock",
    `, createdAtBlock_lte: ${B}`
  );
  const eLaunches = await envioAll(
    "Launch",
    "id status path creator_id strategy createdAtBlock createdAtTx distributedAmount pool_id hasTraded updatedAtBlock",
    `, createdAtBlock: { _lte: ${B} }`
  );

  const gById = new Map(gLaunches.map((l) => [l.id, l]));
  const eById = new Map(eLaunches.map((l) => [l.id, l]));

  if (gLaunches.length === eLaunches.length) {
    ok(`count matches: ${gLaunches.length} launches created <= block ${B}`);
  } else {
    fail(
      `count differs: goldsky ${gLaunches.length} vs envio ${eLaunches.length}`
    );
    const onlyG = [...gById.keys()].filter((k) => !eById.has(k)).slice(0, 5);
    const onlyE = [...eById.keys()].filter((k) => !gById.has(k)).slice(0, 5);
    if (onlyG.length) console.log(`        only in goldsky: ${onlyG.join(", ")}`);
    if (onlyE.length) console.log(`        only in envio:   ${onlyE.join(", ")}`);
  }

  let compared = 0;
  let skippedUnsettled = 0;
  const diffs = [];

  for (const [id, g] of gById) {
    const e = eById.get(id);
    if (!e) continue;
    // Both sides must have stopped mutating this row before B, otherwise the
    // difference is sync progress rather than a bug.
    if (Number(g.updatedAtBlock) > B || Number(e.updatedAtBlock) > B) {
      skippedUnsettled++;
      continue;
    }
    compared++;
    const cmp = [
      ["status", g.status, e.status],
      ["path", g.path, e.path],
      ["creator", g.creator?.id, e.creator_id],
      ["strategy", g.strategy, e.strategy],
      ["createdAtBlock", g.createdAtBlock, e.createdAtBlock],
      ["createdAtTx", g.createdAtTx, e.createdAtTx],
      ["distributedAmount", g.distributedAmount, e.distributedAmount],
      ["pool", g.pool?.id ?? null, e.pool_id ?? null],
      ["hasTraded", g.hasTraded, e.hasTraded],
    ];
    for (const [field, a, b] of cmp) {
      if (norm(a) !== norm(b)) {
        diffs.push(`${id}.${field}: goldsky=${norm(a)} envio=${norm(b)}`);
      }
    }
  }

  if (diffs.length === 0) {
    ok(`${compared} settled launches agree on every field`);
  } else {
    fail(`${diffs.length} field differences across ${compared} settled launches`);
    for (const d of diffs.slice(0, 20)) console.log(`        ${d}`);
    if (diffs.length > 20) console.log(`        ...and ${diffs.length - 20} more`);
  }
  if (skippedUnsettled) {
    console.log(
      `        (${skippedUnsettled} rows still mutating after block ${B}, excluded)`
    );
  }

  // ---- tokens -------------------------------------------------------------
  console.log("\nToken metadata");
  const gTokens = await goldskyAll(
    "tokens",
    "id name symbol decimals totalSupply",
    `, firstSeenBlock_lte: ${B}`
  );
  const eTokens = await envioAll(
    "Token",
    "id name symbol decimals totalSupply",
    `, firstSeenBlock: { _lte: ${B} }`
  );
  const eTokById = new Map(eTokens.map((t) => [t.id, t]));

  let tokenDiffs = 0;
  let tokenCompared = 0;
  for (const g of gTokens) {
    const e = eTokById.get(g.id);
    if (!e) continue;
    tokenCompared++;
    for (const f of ["name", "symbol", "decimals", "totalSupply"]) {
      if (norm(g[f]) !== norm(e[f])) {
        if (tokenDiffs < 10) {
          console.log(`        ${g.id}.${f}: goldsky=${norm(g[f])} envio=${norm(e[f])}`);
        }
        tokenDiffs++;
      }
    }
  }
  if (tokenDiffs === 0) ok(`${tokenCompared} tokens agree on name/symbol/decimals/supply`);
  else fail(`${tokenDiffs} token metadata differences over ${tokenCompared} tokens`);

  // ---- the decimals trap --------------------------------------------------
  // A token that never answered decimals() must be null on both sides. Zero
  // here is the 10^18 pricing bug, and it is silent — it never throws.
  const zeroDecG = gTokens.filter((t) => t.decimals === 0).length;
  const zeroDecE = eTokens.filter((t) => t.decimals === 0).length;
  if (zeroDecG === zeroDecE) ok(`zero-decimals tokens agree (${zeroDecG})`);
  else fail(`zero-decimals count differs: goldsky ${zeroDecG} vs envio ${zeroDecE}`);

  // ---- globals ------------------------------------------------------------
  // Only meaningful when both sides sit at the same height; counters are
  // cumulative and every extra block moves them.
  console.log("\nGlobals");
  if (gHead === eHead) {
    const gG = (await gql(GOLDSKY, `{ global(id:"1"){ totalLaunches totalAuctions totalCreators totalSwaps } }`)).global;
    const eG = (await gql(ENVIO, `{ GlobalStats { totalLaunches totalAuctions totalCreators totalSwaps } }`)).GlobalStats[0];
    for (const f of ["totalLaunches", "totalAuctions", "totalCreators", "totalSwaps"]) {
      if (norm(gG[f]) === norm(eG[f])) ok(`${f} = ${gG[f]}`);
      else fail(`${f}: goldsky=${gG[f]} envio=${eG[f]}`);
    }
  } else {
    console.log(
      `  skip  heads differ (${gHead} vs ${eHead}); cumulative counters are not comparable`
    );
  }

  console.log(
    `\n${failures === 0 ? "PASS" : `FAIL (${failures} check${failures === 1 ? "" : "s"})`}`
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(`\nERROR: ${e.message}`);
  process.exit(2);
});
