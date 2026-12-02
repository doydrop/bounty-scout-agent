/**
 * Offline dry-run for the tool-runner loop. No network, no kpass, no spend.
 *
 * The scripted transport mirrors the recorded dry-run fixture
 * (fixtures/dry-run/scout.json): the plan's 3 searches, then the 4 metas +
 * 4 extracts the fixture can pay for. The FixturePayer answers them from
 * the same fixture, so the loop proves itself end to end: startRun ->
 * WAITING FOR TOOL (3 search calls) -> submit -> WAITING FOR TOOL
 * (8 enrich calls) -> submit -> completed with a final message.
 * Simulated spend is $0.076 of the $0.25 cap. Real spend is $0.
 */
import path from "node:path";
import { BudgetedPayer, BudgetLedger } from "../kite/budget.js";
import { FixturePayer, loadDryRunFixture } from "../kite/mock.js";
import { KpassCliPayer } from "../kite/kpass.js";
import type { AppConfig } from "../config.js";
import { runToolLoop, type ToolLoopResult } from "./runner.js";
import { MockTransport, type GraphRunResponse } from "./transport.js";

export const DRY_RUN_GRAPH_ID = "gr_c39c9b7708838a75";

export const DRY_RUN_INPUT =
  "Bounty Scout dry-run: find Solana bounties, contests, and short paid gigs " +
  "that fit free-or-gas entry and about 30 minutes of effort. Budget $0.25.";

const SEARCH_URLS = {
  blinks: "https://earn.superteam.fun/listings/solana-blinks-design-sprint",
  meteora: "https://earn.superteam.fun/listings/meteora-lp-explainer-thread",
  colosseum: "https://colosseum.org/radar/weekend-copy",
  dework: "https://app.dework.xyz/solana-eco/readme-pass",
};

function call(id: string, name: string, args: Record<string, unknown>): GraphRunResponse["output"][number] {
  return { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) };
}

export function createDryRunTransport(): MockTransport {
  const turns: GraphRunResponse[] = [
    {
      id: "resp_dryrun_1",
      status: "waiting_for_tool",
      output: [
        call("call_search_lite", "agent402_search", {
          tool: "search-lite",
          query: "Solana creative design bounty free contest",
          count: 5,
          freshness: "pw",
        }),
        call("call_search", "agent402_search", {
          tool: "search",
          query: "Solana hackathon bounty Superteam earn",
          count: 8,
          freshness: "pw",
        }),
        call("call_search_news", "agent402_search", {
          tool: "search-news",
          query: "Solana bounty deadline this week",
          count: 5,
          freshness: "pd",
          country: "US",
        }),
      ],
    },
    {
      id: "resp_dryrun_2",
      status: "waiting_for_tool",
      output: [
        ...Object.values(SEARCH_URLS).map((url, i) => call(`call_meta_${i}`, "agent402_meta", { url })),
        ...Object.values(SEARCH_URLS).map((url, i) => call(`call_extract_${i}`, "agent402_extract", { url })),
      ],
    },
    {
      id: "resp_dryrun_3",
      status: "completed",
      output: [
        {
          type: "message",
          text: "Digest ready: 4 opportunities ranked, 1 dropped for legitimacy. Simulated spend $0.076 of $0.25.",
        },
      ],
    },
  ];
  return new MockTransport(turns);
}

export async function runDryRun(config: AppConfig): Promise<ToolLoopResult> {
  const fixture = loadDryRunFixture(path.join(config.fixturesDir, "dry-run", "scout.json"));
  const sessionId = "sess_dry_run";
  const ledger = BudgetLedger.fromUsd(
    config.criteria.budgetUsd,
    Math.min(config.kiteMaxPerTx, config.criteria.budgetUsd),
    config.slackUsd,
  );
  const payer = new BudgetedPayer(
    new FixturePayer(fixture.calls, { sessionId, capUsd: config.criteria.budgetUsd }),
    ledger,
    { sessionId },
  );
  return runToolLoop({
    transport: createDryRunTransport(),
    payer,
    ledger,
    graphId: DRY_RUN_GRAPH_ID,
    input: DRY_RUN_INPUT,
    agent402BaseUrl: config.agent402BaseUrl,
    sessionId,
    maxRenders: config.maxRenders,
    timeoutMs: config.runTimeoutMs,
  });
}

/** Live payer stack: BudgetedPayer over the real kpass CLI payer. */
export function createLivePayer(config: AppConfig, ledger: BudgetLedger): BudgetedPayer {
  if (!config.kiteSessionId) {
    throw new Error("Live mode needs an approved Kite session (KITE_SESSION_ID).");
  }
  return new BudgetedPayer(
    new KpassCliPayer({
      bin: config.kpassBin,
      sessionId: config.kiteSessionId,
      capUsd: ledger.capUsd(),
      cwd: config.kpassCwd,
    }),
    ledger,
    { sessionId: config.kiteSessionId },
  );
}
