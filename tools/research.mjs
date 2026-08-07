#!/usr/bin/env node
/**
 * Research harness — hypothesis testing over historical launches.
 *
 *   node tools/research.mjs list                 # what hypotheses exist
 *   node tools/research.mjs run                  # all of them, train + holdout
 *   node tools/research.mjs run H3 H4            # named ones only
 *   node tools/research.mjs selftest             # validate the harness itself
 *   node tools/research.mjs run --json out.json  # machine-readable
 *
 * Reads the Envio Postgres the same way tools/analytics.mjs does: `docker exec`
 * into the Envio-managed container by default, or set DATABASE_URL.
 *
 * This does not trade. It does not connect to a wallet. It answers one
 * question per hypothesis — +EV, -EV, inconclusive, or insufficient evidence —
 * and the honest answer is usually the last two.
 */

import { writeFile } from "node:fs/promises";
import { loadTimelines } from "./research/extract.mjs";
import { annotateSmartMoney } from "./research/features.mjs";
import { prepare, timeSplit, runHypothesis, DEFAULT_COSTS, MIN_SAMPLES } from "./research/engine.mjs";
import { ALL, BY_ID, NULL_CONTROL } from "./research/hypotheses.mjs";
import { syntheticTimelines } from "./research/selftest.mjs";

const pct = (x) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "—");
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

const VERDICT_MARK = {
  "+EV": "+EV",
  "-EV": "-EV",
  INCONCLUSIVE: "inconclusive",
  "INSUFFICIENT EVIDENCE": "insufficient evidence",
};

function printCohort(label, r) {
  const s = r.signal;
  const b = r.base;
  console.log(
    `    ${pad(label, 8)} n=${lpad(s.n, 4)}  ` +
      `mean ${lpad(pct(s.mean), 8)}  med ${lpad(pct(s.median), 8)}  ` +
      `hit ${lpad(pct(s.hitRate), 6)}  ` +
      `CI[${pct(s.ciLow)}, ${pct(s.ciHigh)}]  ` +
      `base ${pct(b.mean)} (n=${b.n})  ` +
      `→ ${VERDICT_MARK[r.verdict] || r.verdict}`,
  );
  if (s.n > 0 && s.n < MIN_SAMPLES)
    console.log(`             (below the ${MIN_SAMPLES}-sample floor — treat as noise)`);
  if (r.unfilled > 0)
    console.log(`             ${r.unfilled} trigger(s) never filled: no swap after the signal`);
  if (s.n >= MIN_SAMPLES && r.signalPessimistic.mean < 0 && s.mean > 0)
    console.log(
      `             optimistic/pessimistic exits disagree ` +
        `(${pct(s.mean)} vs ${pct(r.signalPessimistic.mean)}) — illiquid exits are carrying it`,
    );
}

function printReport(report) {
  console.log(`\n${report.id} — ${report.title}`);
  console.log(`  ${report.rationale}`);
  for (const row of report.results) {
    console.log(`  ${row.horizon}:`);
    printCohort("train", row.train);
    printCohort("holdout", row.holdout);
    // Two very different failures share the shape "train yes, holdout no", and
    // conflating them would either scare you off a real edge or sell you a fake
    // one. A holdout that disagreed is evidence against; a holdout too small to
    // speak is not evidence of anything.
    if (row.train.verdict === "+EV" && row.holdout.verdict === "INSUFFICIENT EVIDENCE")
      console.log(`             holdout too small to confirm or refute — collect more launches`);
    else if (row.train.verdict === "+EV" && row.holdout.verdict !== "+EV")
      console.log(`             train survives, holdout refuses — overfitting, not an edge`);
  }
}

function printHeader(counts) {
  console.log("\n" + "─".repeat(78));
  console.log("Research harness — historical hypothesis test");
  console.log("─".repeat(78));
  console.log(
    `cohort: ${counts.total} launches  ` +
      `(train ${counts.train} / holdout ${counts.holdout}, split by launch time)`,
  );
  console.log(
    `costs:  ${DEFAULT_COSTS.slippageBps}bps slippage + pool fee per side, ` +
      `$${DEFAULT_COSTS.gasUsd} gas, $${DEFAULT_COSTS.positionUsd} fixed size`,
  );
  console.log(
    `guards: point-in-time signals · fills strictly after trigger · ` +
      `dead launches retained · chronological smart-money labels`,
  );
}

function printFooter(reports) {
  const nullReport = reports.find((r) => r.id === "NULL");
  console.log("\n" + "─".repeat(78));
  if (nullReport) {
    const bad = nullReport.results.some((r) => r.holdout.verdict === "+EV");
    console.log(
      bad
        ? "CONTROL FAILED — the null hypothesis reported +EV. The harness is broken;\n" +
            "discard every result above and fix it before reading anything into them."
        : "Control passed: the information-free hypothesis did not report +EV.",
    );
  }
  const survivors = reports.filter(
    (r) => r.id !== "NULL" && r.results.some((x) => x.holdout.verdict === "+EV"),
  );
  console.log(
    survivors.length
      ? `Survived holdout: ${survivors.map((r) => r.id).join(", ")}. ` +
          `Re-run on fresh data before believing it.`
      : "Nothing survived holdout. That is a result, and a cheap one.",
  );
  console.log("─".repeat(78) + "\n");
}

// --- commands --------------------------------------------------------------

function cmdList() {
  console.log("");
  for (const h of ALL) {
    console.log(`${pad(h.id, 6)} ${h.title}`);
    console.log(`       ${h.rationale}\n`);
  }
}

async function cmdRun(ids, { json, synthetic = false } = {}) {
  const timelines = synthetic ? syntheticTimelines() : await loadTimelines();
  annotateSmartMoney(timelines);
  prepare(timelines);

  const split = timeSplit(timelines);
  printHeader({ total: timelines.size, train: split.train.length, holdout: split.holdout.length });

  const chosen = ids.length ? ids.map((id) => BY_ID[id]).filter(Boolean) : ALL;
  if (ids.length && chosen.length !== ids.length) {
    const missing = ids.filter((id) => !BY_ID[id]);
    console.error(`unknown hypothesis: ${missing.join(", ")}`);
    process.exitCode = 1;
    return null;
  }
  // The control always runs; a result you cannot falsify is not a result.
  if (!chosen.includes(NULL_CONTROL)) chosen.push(NULL_CONTROL);

  const reports = chosen.map((h) => runHypothesis(h, split));
  for (const r of reports) printReport(r);
  printFooter(reports);

  if (json) {
    await writeFile(json, JSON.stringify({ generatedAt: Date.now(), costs: DEFAULT_COSTS, reports }, null, 2));
    console.log(`wrote ${json}`);
  }
  return reports;
}

/**
 * Self-test: run the whole engine against generated fixtures where the answer
 * is known in advance. Requires no database, so it is the thing to run first
 * on a clean checkout, and it is what proves the guards actually bite.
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
const synthetic = argv.includes("--synthetic");
const ids = argv
  .slice(1)
  .filter((a) => !a.startsWith("--") && a !== json);

try {
  if (cmd === "list") cmdList();
  else if (cmd === "selftest") await cmdSelftest();
  else if (cmd === "run") await cmdRun(ids, { json, synthetic });
  else {
    console.error(`unknown command: ${cmd}\nuse: list | run | selftest`);
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`\n${err.message}\n`);
  if (/docker|psql|ECONNREFUSED|does not exist/i.test(err.message)) {
    console.error(
      "The Envio database has to be running and synced:\n" +
        "  npm run envio:dev\n" +
        "Or point at another host with DATABASE_URL.\n" +
        "To exercise the harness with no database at all:\n" +
        "  npm run research:selftest\n",
    );
  }
  process.exitCode = 1;
}
