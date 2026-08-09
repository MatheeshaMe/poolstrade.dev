#!/usr/bin/env node
/**
 * Research harness — hypothesis testing over historical launches.
 *
 *   node tools/research.mjs list                 # what hypotheses exist
 *   node tools/research.mjs validate             # fill-simulator gate (run first)
 *   node tools/research.mjs truth                # re-measure ground truth
 *   node tools/research.mjs collinearity         # which features are the same feature
 *   node tools/research.mjs exits                # A2 — exit-rule sweep
 *   node tools/research.mjs run                  # all hypotheses, train + holdout
 *   node tools/research.mjs run A1 A3            # named ones only
 *   node tools/research.mjs selftest             # validate the harness itself
 *   node tools/research.mjs run --json out.json  # machine-readable
 *
 * Reads the Envio Postgres the same way tools/analytics.mjs does: `docker exec`
 * into the Envio-managed container by default, or set DATABASE_URL.
 *
 * This does not trade. It does not connect to a wallet. It answers one question
 * per hypothesis — tradeable, candidate, rejected, or insufficient evidence —
 * and the honest answer is usually the last one.
 */

import { writeFile } from "node:fs/promises";
import { loadTimelines } from "./research/extract.mjs";
import { validateSimulator } from "./research/fills.mjs";
import { prepare, runHypothesis, runExitSweep } from "./research/engine.mjs";
import {
  SIZE_LADDER,
  BENCHMARK_SIZE_USD,
  GAS_ROUND_TRIP_USD,
  COST_CEILING_BPS,
} from "./research/outcomes.mjs";
import { MIN_SAMPLES, MIN_DISTINCT_TOKENS, benjaminiHochberg } from "./research/stats.mjs";
import { ALL, BY_ID, NULL_CONTROL, A2_EXIT_RULES } from "./research/hypotheses.mjs";

const pct = (x) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "—");
const bps = (x) => (Number.isFinite(x) ? `${x.toFixed(0)}bps` : "—");
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

/** Proportional bar for the capacity curve. Negative rungs get a hollow mark. */
function bar(value, scale) {
  if (!Number.isFinite(value)) return "";
  if (value <= 0) return "░";
  const n = Math.max(1, Math.round((value / scale) * 16));
  return "█".repeat(Math.min(n, 24));
}

// --- reporting -------------------------------------------------------------

function printLadder(ladder, indent = "    ") {
  const scale = Math.max(
    ...ladder.map((r) => (Number.isFinite(r.summary.median) ? Math.abs(r.summary.median) : 0)),
    0.01,
  );
  for (const r of ladder) {
    const s = r.summary;
    const mark = r.size === BENCHMARK_SIZE_USD ? "  ← benchmark" : "";
    const prefix = r.size === BENCHMARK_SIZE_USD ? "  ▶ " : "    ";
    console.log(
      `${indent}${prefix}${pad("$" + r.size, 6)} ${lpad(pct(s.median), 8)}  ` +
        `${pad(bar(s.median, scale), 18)} ` +
        `n=${lpad(s.n, 4)} tok=${lpad(s.distinctTokens, 3)} fill ${lpad(pct(r.fillRate), 6)}${mark}`,
    );
  }
}

function printCohort(label, r) {
  const s = r.benchmark.summary;
  console.log(
    `    ${pad(label, 8)} n=${lpad(s.n, 4)} tok=${lpad(s.distinctTokens, 3)}  ` +
      `med ${lpad(pct(s.median), 8)}  winsor ${lpad(pct(s.winsorMean), 8)}  ` +
      `CI[${pct(s.ciMedianLow)}, ${pct(s.ciMedianHigh)}]  ` +
      `→ ${r.verdict}`,
  );
  console.log(
    `             timing ${pct(r.timingControl.summary.median)}  ` +
      `momentum ${pct(r.momentumControl.summary.median)}  ` +
      `fill ${pct(r.benchmark.fillRate)}  ` +
      `censored ${r.benchmark.censored}  ` +
      `exit-thinner ${pct(r.benchmark.exitTighterPct)}`,
  );
  if (r.reasons?.length) console.log(`             fails: ${r.reasons.join(" · ")}`);
}

function printReport(report) {
  console.log(`\n${report.id} [${report.tier}] — ${report.title}`);
  console.log(`  ${report.rationale}`);
  if (report.residualised) console.log(`  (reported on the residual after removing same-window price return)`);

  for (const row of report.results) {
    console.log(
      `  ${row.horizon}:  cohort ${row.cohort.train} train / ${row.cohort.holdout} holdout` +
        (row.cohort.censoredOut ? `  (${row.cohort.censoredOut} launches censored out by the tape end)` : "") +
        (row.params ? `  params ${JSON.stringify(row.params)}` : ""),
    );
    printCohort("train", row.train);
    printCohort("holdout", row.holdout);

    if (row.train.verdict === "TRADEABLE" && row.holdout.verdict === "INSUFFICIENT EVIDENCE")
      console.log(`             holdout too small to confirm or refute — collect more launches`);
    else if (row.train.verdict === "TRADEABLE" && row.holdout.verdict !== "TRADEABLE")
      console.log(`             train survives, holdout refuses — overfitting, not an edge`);
  }

  // The capacity curve is shown for the horizon with the most holdout evidence,
  // because a curve drawn on four observations is decoration.
  const best = [...report.results].sort(
    (a, b) => b.holdout.benchmark.summary.distinctTokens - a.holdout.benchmark.summary.distinctTokens,
  )[0];
  if (best && best.holdout.benchmark.summary.n > 0) {
    console.log(`\n  CAPACITY CURVE (holdout, ${best.horizon}, median net return)`);
    printLadder(best.holdout.ladder);
  }
}

function printHeader(counts, meta) {
  console.log("\n" + "─".repeat(84));
  console.log("Research harness — historical hypothesis test");
  console.log("─".repeat(84));
  console.log(
    `cohort:  ${counts.total} launches indexed; train/holdout split 70/30 by launch time,\n` +
      `         re-cut per horizon over the launches the tape can actually observe`,
  );
  console.log(
    `tape:    ceiling block ${meta.ceilingBlock.toLocaleString()}, ` +
      `ends ${new Date(meta.tapeEndTs * 1000).toISOString().replace("T", " ").slice(0, 16)}  ` +
      `— horizons past this are CENSORED, not flat`,
  );
  console.log(
    `costs:   v4 tick-math fills · fee from the fill swap's own Swap.fee · ` +
      `$${GAS_ROUND_TRIP_USD} gas round trip`,
  );
  console.log(
    `ladder:  ${SIZE_LADDER.map((s) => "$" + s).join(" ")}   ` +
      `benchmark $${BENCHMARK_SIZE_USD}, cost ceiling ${COST_CEILING_BPS}bps`,
  );
  console.log(
    `stats:   median + token block bootstrap · winsorised mean · ` +
      `min ${MIN_SAMPLES} triggers AND ${MIN_DISTINCT_TOKENS} distinct tokens`,
  );
  console.log(
    `guards:  point-in-time signals · fills strictly after trigger · dead launches retained ·\n` +
      `         thresholds fit on train and frozen · timing + momentum + null controls`,
  );
}

function printFooter(reports) {
  console.log("\n" + "─".repeat(84));

  const nullReport = reports.find((r) => r.id === "NULL");
  if (nullReport) {
    const bad = nullReport.results.some(
      (r) => r.holdout.verdict === "TRADEABLE" || r.train.verdict === "TRADEABLE",
    );
    console.log(
      bad
        ? "CONTROL FAILED — the information-free hypothesis reported TRADEABLE. The harness is\n" +
            "broken; discard every result above and fix it before reading anything into them."
        : "Control passed: the information-free hypothesis did not report TRADEABLE.",
    );
  }

  // Benjamini–Hochberg across the registered set, at the benchmark size only.
  const testable = reports.filter((r) => r.tier !== "C");
  const pValues = testable.map((r) =>
    Math.min(...r.results.map((x) => (Number.isFinite(x.holdout.pValue) ? x.holdout.pValue : 1))),
  );
  if (testable.length) {
    const survives = benjaminiHochberg(pValues, 0.05);
    const passed = testable.filter((_, i) => survives[i]).map((r) => r.id);
    console.log(
      `Multiple testing: ${testable.length} hypotheses registered, BH-FDR at q=0.05 → ` +
        (passed.length ? passed.join(", ") : "none survive"),
    );
  }

  const survivors = reports.filter(
    (r) => r.tier !== "C" && r.results.some((x) => x.holdout.verdict === "TRADEABLE"),
  );
  const candidates = reports.filter(
    (r) => r.tier !== "C" && r.results.some((x) => x.holdout.verdict === "CANDIDATE"),
  );
  console.log(
    survivors.length
      ? `Survived holdout: ${survivors.map((r) => r.id).join(", ")}. Re-run on a fresh cohort before believing it.`
      : candidates.length
        ? `No hypothesis cleared holdout. Candidates worth more data: ${candidates.map((r) => r.id).join(", ")}.`
        : "Nothing survived holdout. That is a result, and a cheap one.",
  );
  console.log("─".repeat(84) + "\n");
}

// --- commands --------------------------------------------------------------

function cmdList() {
  console.log("");
  for (const h of ALL) {
    console.log(`${pad(h.id, 6)} [${h.tier}] ${h.title}`);
    console.log(`       ${h.rationale}`);
    if (h.falsifier) console.log(`       falsifier: ${h.falsifier}`);
    console.log("");
  }
  console.log(`A2     [A] Exit-rule sweep — run with: node tools/research.mjs exits`);
  for (const r of A2_EXIT_RULES) console.log(`         ${pad(r.id, 6)} ${r.label}`);
  console.log("");
}

/**
 * The blocking gate of SPEC V.3.
 *
 * If the simulator cannot reproduce trades that actually happened, it cannot
 * price yours, and every number the harness produces is fiction. This is the
 * first thing to run and the only thing whose failure invalidates everything.
 */
async function cmdValidate() {
  const { timelines, meta } = await loadTimelines();
  const r = validateSimulator(timelines);

  console.log("\n" + "─".repeat(84));
  console.log("Fill simulator validation — SPEC V.3 blocking gate");
  console.log("─".repeat(84));
  console.log(`ceiling block ${meta.ceilingBlock.toLocaleString()}`);
  console.log(`replayed ${r.pairs.toLocaleString()} real swaps through the simulator\n`);
  console.log(`  the move being predicted:   median ${bps(r.move.medianBps)}  ` +
    `p75 ${bps(r.move.p75Bps)}  p95 ${bps(r.move.p95Bps)}  p99 ${bps(r.move.p99Bps)}`);
  console.log(`  error, stable liquidity:    median ${bps(r.stable.medianBps)}  ` +
    `p95 ${bps(r.stable.p95Bps)}  p99 ${bps(r.stable.p99Bps)}  max ${bps(r.stable.maxBps)}`);
  console.log(`                              n=${r.stable.n.toLocaleString()}  ` +
    `within 5bps: ${pct(r.stable.within5)}`);
  console.log(`  error, all pairs:           median ${bps(r.all.medianBps)}  ` +
    `p95 ${bps(r.all.p95Bps)}  within 5bps: ${pct(r.all.within5)}`);
  console.log(`  out-of-range (unfillable):  ${r.skippedRange.toLocaleString()}`);

  const pass = r.stable.n >= 10_000 && r.stable.medianBps < 5;
  console.log("");
  console.log(
    pass
      ? `GATE PASSED — median error ${bps(r.stable.medianBps)} < 5bps on ${r.stable.n.toLocaleString()} swaps,\n` +
          `against a median move of ${bps(r.move.medianBps)}. The simulator reproduces the pool's own math.`
      : `GATE FAILED — do not trust any downstream number. Median error ${bps(r.stable.medianBps)}.`,
  );
  console.log("─".repeat(84) + "\n");
  process.exitCode = pass ? 0 : 1;
}

async function cmdRun(ids, { json } = {}) {
  const { timelines, meta } = await loadTimelines();
  prepare(timelines);
  printHeader({ total: timelines.size }, meta);

  const chosen = ids.length ? ids.map((id) => BY_ID[id]).filter(Boolean) : ALL;
  if (ids.length && chosen.length !== ids.length) {
    const missing = ids.filter((id) => !BY_ID[id]);
    console.error(`unknown hypothesis: ${missing.join(", ")}`);
    process.exitCode = 1;
    return null;
  }
  // The control always runs; a result you cannot falsify is not a result.
  if (!chosen.includes(NULL_CONTROL)) chosen.push(NULL_CONTROL);

  const reports = chosen.map((h) => runHypothesis(h, timelines));
  for (const r of reports) printReport(r);
  printFooter(reports);

  if (json) {
    await writeFile(
      json,
      JSON.stringify({ generatedAt: Date.now(), meta, reports }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2),
    );
    console.log(`wrote ${json}`);
  }
  return reports;
}

/**
 * A2 — the exit-rule sweep.
 *
 * Held-fixed entry, varied exit. Ranked above every entry hypothesis in the
 * spec because the return distribution's mass is in the left tail, and because
 * every traded launch contributes an observation.
 */
async function cmdExits({ json } = {}) {
  const { timelines, meta } = await loadTimelines();
  prepare(timelines);

  printHeader({ total: timelines.size }, meta);
  console.log(`\nA2 [A] — Exit-rule research`);
  console.log(`  Given a position, does a mechanical exit beat holding to the horizon?`);

  const sweep = runExitSweep(timelines);
  console.log(
    `\n  entry: unconditional at first swap + ${sweep.entryAgeS}s · horizon ${sweep.horizon} · ` +
      `benchmark $${BENCHMARK_SIZE_USD}\n` +
      `  cohort: ${sweep.cohort.train} train / ${sweep.cohort.holdout} holdout ` +
      `(${sweep.cohort.censoredOut} censored out by the tape end)\n`,
  );
  console.log(
    `  ${pad("exit rule", 34)} ${lpad("train med", 10)} ${lpad("tok", 5)}   ` +
      `${lpad("holdout med", 12)} ${lpad("tok", 5)} ${lpad("fill", 7)}`,
  );
  for (const row of sweep.rows) {
    const label = A2_EXIT_RULES.find((r) => r.id === row.exitRuleId)?.label || row.exitRuleId;
    const tr = row.cohorts.train.summary;
    const ho = row.cohorts.holdout.summary;
    console.log(
      `  ${pad(label, 34)} ${lpad(pct(tr.median), 10)} ${lpad(tr.distinctTokens, 5)}   ` +
        `${lpad(pct(ho.median), 12)} ${lpad(ho.distinctTokens, 5)} ${lpad(pct(row.cohorts.holdout.fillRate), 7)}`,
    );
  }

  const hold = sweep.rows.find((r) => r.exitRuleId === "hold");
  const best = [...sweep.rows].sort(
    (a, b) => b.cohorts.holdout.summary.median - a.cohorts.holdout.summary.median,
  )[0];
  console.log("");
  if (best && hold && best.exitRuleId !== "hold" && best.cohorts.holdout.summary.median > hold.cohorts.holdout.summary.median)
    console.log(
      `  Best on holdout: ${best.exitRuleId} at ${pct(best.cohorts.holdout.summary.median)} ` +
        `vs hold-to-horizon ${pct(hold.cohorts.holdout.summary.median)}.`,
    );
  else console.log(`  No exit rule beat hold-to-horizon on holdout. A2 is falsified as stated.`);

  console.log(`\n  CAPACITY CURVE — best rule (${best.exitRuleId}), holdout`);
  printLadder(best.cohorts.holdoutLadder);
  console.log("");

  if (json) {
    await writeFile(json, JSON.stringify({ generatedAt: Date.now(), meta, sweep }, null, 2));
    console.log(`wrote ${json}`);
  }
}

async function cmdCollinearity() {
  const { collinearityAudit } = await import("./research/audit.mjs");
  const { timelines } = await loadTimelines();
  prepare(timelines);
  collinearityAudit(timelines);
}

async function cmdTruth({ json } = {}) {
  const { groundTruth } = await import("./research/audit.mjs");
  await groundTruth({ json });
}

/**
 * Self-test: run the whole engine against generated fixtures where the answer
 * is known in advance. Requires no database, so it is the thing to run first on
 * a clean checkout, and it is what proves the guards actually bite.
 */
async function cmdSelftest() {
  const { runSelftest } = await import("./research/selftest.mjs");
  const ok = await runSelftest();
  process.exitCode = ok ? 0 : 1;
}

// --- entry -----------------------------------------------------------------

const argv = process.argv.slice(2);
const cmd = argv[0] || "run";
const jsonIdx = argv.indexOf("--json");
const json = jsonIdx !== -1 ? argv[jsonIdx + 1] : null;
const ids = argv.slice(1).filter((a) => !a.startsWith("--") && a !== json);

try {
  if (cmd === "list") cmdList();
  else if (cmd === "validate") await cmdValidate();
  else if (cmd === "truth") await cmdTruth({ json });
  else if (cmd === "collinearity") await cmdCollinearity();
  else if (cmd === "exits") await cmdExits({ json });
  else if (cmd === "selftest") await cmdSelftest();
  else if (cmd === "run") await cmdRun(ids, { json });
  else {
    console.error(
      `unknown command: ${cmd}\nuse: list | validate | truth | collinearity | exits | run | selftest`,
    );
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`\n${err.stack || err.message}\n`);
  if (/docker|psql|ECONNREFUSED|does not exist/i.test(err.message)) {
    console.error(
      "The Envio database has to be running:\n" +
        "  npm run envio:dev\n" +
        "Or point at another host with DATABASE_URL.\n" +
        "To exercise the harness with no database at all:\n" +
        "  npm run research:selftest\n",
    );
  }
  process.exitCode = 1;
}
