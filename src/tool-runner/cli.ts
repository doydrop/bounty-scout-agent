#!/usr/bin/env tsx
/**
 * Tool-runner CLI: drive a console graph run's WAITING FOR TOOL loop from
 * this machine, executing paid Agent402 calls through the Kite Passport
 * session under the repo's budget gate.
 *
 * Usage:
 *   pnpm tool-runner [--dry-run] [--live] [--graph-id <id>]
 *
 * --dry-run (default): offline fixture loop. No network, no kpass, $0 real.
 * --live: ONE live run. Requires ALL of:
 *   - TOOL_RUNNER_LIVE_CONFIRMED=1
 *   - OPENSERV_API_KEY (or SERV_API_KEY)
 *   - KITE_SESSION_ID (an approved passkey session on this machine)
 *   - kpass on PATH
 *   - SERV_GRAPH_RUN_URL set to the run endpoint VERIFIED against the live
 *     console (see TOOL-RUNNER.md). Live refuses to start without it:
 *     the public Responses API default does not prove the saved console
 *     graph executes, and guessing would burn SERV credits on a run that
 *     may not be the graph at all.
 *
 * Secrets (OPENSERV_API_KEY, KITE_SESSION_ID) are read from env only and
 * are never printed. Receipts are written to data/ (gitignored).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertLiveRunReady, loadConfig } from "../config.js";
import { BudgetLedger } from "../kite/budget.js";
import { errorMessage } from "../secrets.js";
import { runToolLoop } from "./runner.js";
import { ResponsesApiTransport } from "./transport.js";
import { DRY_RUN_GRAPH_ID, createLivePayer, runDryRun } from "./dry-run.js";

function usage(): void {
  console.log("Usage: pnpm tool-runner [--dry-run] [--live] [--graph-id <id>]");
  console.log("  --dry-run  Offline fixture loop (default). No network, no spend.");
  console.log("  --live     One live graph run. Needs TOOL_RUNNER_LIVE_CONFIRMED=1,");
  console.log("             OPENSERV_API_KEY, KITE_SESSION_ID, kpass, SERV_GRAPH_RUN_URL.");
}

function parseArgs(argv: string[]): { live: boolean; graphId: string } {
  let live = false;
  let graphId = DRY_RUN_GRAPH_ID;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--live") live = true;
    else if (arg === "--dry-run") live = false;
    else if (arg === "--graph-id") {
      const next = argv[i + 1];
      if (!next) throw new Error("--graph-id needs a value.");
      graphId = next;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      usage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument "${arg}".`);
    }
  }
  return { live, graphId };
}

function liveInput(config: ReturnType<typeof loadConfig>): string {
  const c = config.criteria;
  return (
    `Bounty Scout live run: find ${c.chains.join(", ")} bounties, contests, and short paid gigs ` +
    `(${c.categories.join(", ")}) that fit ${c.entryCost} entry and about ${c.maxEffortMinutes} minutes of effort. ` +
    `Budget $${c.budgetUsd.toFixed(2)}, per-transaction cap $${config.kiteMaxPerTx.toFixed(2)}.`
  );
}

async function main(): Promise<void> {
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(errorMessage(err));
    usage();
    process.exitCode = 2;
    return;
  }

  if (!args.live) {
    const config = loadConfig(
      { ...process.env, SCOUT_MODE: "dry-run" },
      { kpassExists: false, loadEnvFile: true },
    );
    const result = await runDryRun(config);
    console.log(`tool-runner dry-run: ${result.status}`);
    console.log(`  calls executed: ${result.callsExecuted}, refused: ${result.callsRefused}`);
    console.log(`  receipts: ${result.receipts.length} (paid ${result.receipts.filter((r) => r.outcome === "paid").length})`);
    console.log(`  simulated spend: $${result.spentUsd.toFixed(3)} of $${config.criteria.budgetUsd.toFixed(2)} cap`);
    console.log(`  real spend: $0 (fixtures only, no network, no kpass)`);
    if (result.finalText) console.log(`  final: ${result.finalText}`);
    if (result.error) console.log(`  error: ${result.error}`);
    const outDir = path.join(config.dataDir, "tool-runner");
    mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, `dry-run-receipts-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileSync(outPath, JSON.stringify({ mode: "dry-run", result }, null, 2));
    console.log(`  receipts: ${outPath}`);
    process.exitCode = result.status === "completed" ? 0 : 1;
    return;
  }

  // ---- live: fail closed on every missing piece ----
  if (process.env.TOOL_RUNNER_LIVE_CONFIRMED !== "1") {
    console.error(
      "Live run refused: set TOOL_RUNNER_LIVE_CONFIRMED=1 to confirm one live run. " +
        "See TOOL-RUNNER.md for what it spends (max $0.25 Kite + SERV credits).",
    );
    process.exitCode = 2;
    return;
  }
  const runUrl = (process.env.SERV_GRAPH_RUN_URL ?? "").trim();
  if (!runUrl) {
    console.error(
      "Live run refused: SERV_GRAPH_RUN_URL is not set. The graph-run endpoint is " +
        "unverified — confirm it against the live console (inspect the network call " +
        "behind the console's \"Run graph\" button) and set it before running live. " +
        "The default /v1/responses endpoint does not prove the saved graph executes.",
    );
    process.exitCode = 2;
    return;
  }
  const config = loadConfig({ ...process.env, SCOUT_MODE: "live" }, { loadEnvFile: true });
  try {
    assertLiveRunReady(config);
  } catch (err) {
    console.error(errorMessage(err));
    process.exitCode = 2;
    return;
  }
  const apiKey = config.servApiKey ?? "";
  const transport = new ResponsesApiTransport({
    runUrl,
    modelsUrl: `${config.servBaseUrl}/v1/models`,
    apiKey,
    model: config.servModel,
  });
  try {
    await transport.verifyAuth();
  } catch (err) {
    console.error(errorMessage(err, [apiKey, config.kiteSessionId ?? ""]));
    process.exitCode = 2;
    return;
  }
  const ledger = BudgetLedger.fromUsd(
    config.criteria.budgetUsd,
    Math.min(config.kiteMaxPerTx, config.criteria.budgetUsd),
    config.slackUsd,
  );
  const payer = createLivePayer(config, ledger);
  console.log(`tool-runner live: graph ${args.graphId}, budget $${ledger.capUsd().toFixed(2)}, per-tx $${config.kiteMaxPerTx.toFixed(2)}`);
  const result = await runToolLoop({
    transport,
    payer,
    ledger,
    graphId: args.graphId,
    input: liveInput(config),
    agent402BaseUrl: config.agent402BaseUrl,
    sessionId: config.kiteSessionId,
    maxRenders: config.maxRenders,
    timeoutMs: config.runTimeoutMs,
    onReceipt: (receipt) => {
      console.log(`  receipt ${receipt.tool} ${receipt.outcome} paid=${receipt.paidAmount ?? "-"} spentTotal=${receipt.spentTotal ?? "-"}`);
    },
  });
  console.log(`tool-runner live: ${result.status}`);
  console.log(`  calls executed: ${result.callsExecuted}, refused: ${result.callsRefused}`);
  console.log(`  spent: $${result.spentUsd.toFixed(3)} of $${ledger.capUsd().toFixed(2)} cap, remaining $${result.remainingUsd.toFixed(3)}`);
  if (result.finalText) console.log(`  final: ${result.finalText}`);
  if (result.error) console.log(`  error: ${errorMessage(new Error(result.error), [apiKey, config.kiteSessionId ?? ""])}`);
  const outDir = path.join(config.dataDir, "tool-runner");
  mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `live-receipts-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(outPath, JSON.stringify({ mode: "live", graphId: args.graphId, result }, null, 2));
  console.log(`  receipts: ${outPath}`);
  process.exitCode = result.status === "completed" ? 0 : 1;
}

main().catch((err: unknown) => {
  console.error(errorMessage(err));
  process.exitCode = 1;
});
