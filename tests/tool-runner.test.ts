import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { PROJECT_ROOT, loadConfig } from "../src/config.js";
import { BudgetedPayer, BudgetLedger, blankReceipt } from "../src/kite/budget.js";
import type { KitePayer, PaidRequest, PaidResult } from "../src/kite/types.js";
import { PayerError } from "../src/kite/types.js";
import { usdToMicro } from "../src/money.js";
import { TOOL_DEFINITIONS } from "../src/tool-runner/tools.js";
import { MockTransport, type GraphRunResponse } from "../src/tool-runner/transport.js";
import { runToolLoop } from "../src/tool-runner/runner.js";
import { runDryRun } from "../src/tool-runner/dry-run.js";

function tempConfig(extra: NodeJS.ProcessEnv = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "scout-tool-runner-"));
  return loadConfig(
    { SCOUT_MODE: "dry-run", SCOUT_DATA_DIR: dataDir, SCOUT_BUDGET_USD: "0.25", ...extra },
    { kpassExists: false, loadEnvFile: false, root: PROJECT_ROOT },
  );
}

function countingPayer(handler: (req: PaidRequest) => PaidResult | Promise<PaidResult>): KitePayer & { calls: PaidRequest[] } {
  const calls: PaidRequest[] = [];
  return {
    calls,
    async remainingBudgetUsd() {
      return 0;
    },
    async execute(req) {
      calls.push(req);
      return handler(req);
    },
  };
}

function paidResult(req: PaidRequest, amount: string, body: unknown = { ok: true }): PaidResult {
  return {
    ok: true,
    merchantStatus: 200,
    body,
    raw: null,
    receipt: {
      ...blankReceipt({
        tool: "search-lite",
        url: req.url,
        method: req.method,
        outcome: "paid",
        idempotencyKey: req.idempotencyKey,
        listPriceUsd: 0.008,
      }),
      paidAmount: amount,
    },
  };
}

function call(id: string, name: string, args: Record<string, unknown>): GraphRunResponse["output"][number] {
  return { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) };
}

function finalMessage(text: string): GraphRunResponse {
  return { id: "resp_final", status: "completed", output: [{ type: "message", text }] };
}

describe("tool-runner tools", () => {
  it("exposes exactly the three paid tools, and no answer tool", () => {
    assert.deepEqual(
      TOOL_DEFINITIONS.map((tool) => tool.name),
      ["agent402_search", "agent402_meta", "agent402_extract"],
    );
    for (const tool of TOOL_DEFINITIONS) {
      assert.equal(tool.type, "function");
      assert.equal(tool.parameters.type, "object");
      assert.ok(tool.parameters.required.length > 0);
      assert.equal(tool.parameters.additionalProperties, false);
    }
    assert.equal(TOOL_DEFINITIONS.some((tool) => tool.name.includes("answer")), false);
  });
});

describe("tool-runner loop", () => {
  it("refuses a call that would break a tiny cap and never calls the inner payer", async () => {
    const inner = countingPayer((req) => paidResult(req, "0.01"));
    const ledger = BudgetLedger.fromUsd(0.005, 0.05, 0.01);
    const payer = new BudgetedPayer(inner, ledger, { sessionId: "sess_test" });
    const transport = new MockTransport([
      {
        id: "resp_1",
        status: "waiting_for_tool",
        output: [call("c1", "agent402_search", { tool: "search", query: "Solana bounty", count: 8 })],
      },
      finalMessage("done"),
    ]);
    const result = await runToolLoop({
      transport,
      payer,
      ledger,
      graphId: "gr_test",
      input: "test",
      agent402BaseUrl: "https://agent402.tools",
      sessionId: "sess_test",
      maxRenders: 1,
      timeoutMs: 480_000,
    });
    assert.equal(result.status, "completed");
    assert.equal(inner.calls.length, 0);
    assert.equal(result.receipts.length, 1);
    assert.equal(result.receipts[0]?.outcome, "skipped_budget");
    assert.equal(result.receipts[0]?.errorCode, "over_budget");
    assert.equal(result.spentUsd, 0);
  });

  it("refuses unknown tools and malformed arguments without execution", async () => {
    const inner = countingPayer((req) => paidResult(req, "0.01"));
    const ledger = BudgetLedger.fromUsd(0.25, 0.05, 0.01);
    const payer = new BudgetedPayer(inner, ledger, { sessionId: "sess_test" });
    const transport = new MockTransport([
      {
        id: "resp_1",
        status: "waiting_for_tool",
        output: [
          { type: "function_call", call_id: "c1", name: "agent402_answer", arguments: "{}" },
          { type: "function_call", call_id: "c2", name: "agent402_search", arguments: "not json" },
        ],
      },
      finalMessage("done"),
    ]);
    const result = await runToolLoop({
      transport,
      payer,
      ledger,
      graphId: "gr_test",
      input: "test",
      agent402BaseUrl: "https://agent402.tools",
      sessionId: "sess_test",
      maxRenders: 1,
      timeoutMs: 480_000,
    });
    assert.equal(result.status, "completed");
    assert.equal(inner.calls.length, 0);
    assert.equal(result.callsRefused, 2);
    assert.equal(result.receipts[0]?.errorCode, "unknown_tool");
    assert.equal(result.receipts[1]?.errorCode, "bad_arguments");
  });

  it("runs the recorded dry-run loop offline: 11 paid, $0.076 simulated", async () => {
    const config = tempConfig();
    const result = await runDryRun(config);
    assert.equal(result.status, "completed");
    assert.equal(result.callsExecuted, 11);
    assert.equal(result.callsRefused, 0);
    assert.equal(result.receipts.filter((r) => r.outcome === "paid").length, 11);
    assert.equal(usdToMicro(result.spentUsd), 76_000);
    assert.match(result.finalText ?? "", /Digest ready/);
    assert.equal(result.receipts.at(-1)?.spentTotal, "0.076");
    assert.equal(new Set(result.receipts.map((r) => r.idempotencyKey)).size, result.receipts.length);
  });

  it("stops spending after session_exhausted and refuses the next call", async () => {
    const inner = countingPayer((req) => {
      const receipt = blankReceipt({
        tool: "search-lite",
        url: req.url,
        method: req.method,
        outcome: "session_exhausted",
        idempotencyKey: req.idempotencyKey,
        listPriceUsd: 0.008,
        errorCode: "session_total_exceeded",
      });
      receipt.paidAmount = "0.008";
      return { ok: false, merchantStatus: 402, body: null, raw: null, receipt };
    });
    const ledger = BudgetLedger.fromUsd(0.25, 0.05, 0.01);
    const payer = new BudgetedPayer(inner, ledger, { sessionId: "sess_test" });
    const transport = new MockTransport([
      {
        id: "resp_1",
        status: "waiting_for_tool",
        output: [
          call("c1", "agent402_search", { tool: "search-lite", query: "Solana bounty one", count: 5 }),
          call("c2", "agent402_search", { tool: "search-lite", query: "Solana bounty two", count: 5 }),
        ],
      },
      finalMessage("done"),
    ]);
    const result = await runToolLoop({
      transport,
      payer,
      ledger,
      graphId: "gr_test",
      input: "test",
      agent402BaseUrl: "https://agent402.tools",
      sessionId: "sess_test",
      maxRenders: 1,
      timeoutMs: 480_000,
    });
    assert.equal(inner.calls.length, 1);
    assert.equal(ledger.stopped, true);
    assert.equal(result.receipts[0]?.outcome, "session_exhausted");
    assert.equal(result.receipts[1]?.outcome, "skipped_budget");
    assert.equal(result.receipts[1]?.errorCode, "session_stopped");
    assert.equal(result.stoppedReason, "session_total_exceeded");
  });

  it("aborts after the deadline without executing further calls", async () => {
    const inner = countingPayer((req) => paidResult(req, "0.008"));
    const ledger = BudgetLedger.fromUsd(0.25, 0.05, 0.01);
    const payer = new BudgetedPayer(inner, ledger, { sessionId: "sess_test" });
    const transport = new MockTransport([
      {
        id: "resp_1",
        status: "waiting_for_tool",
        output: [call("c1", "agent402_search", { tool: "search-lite", query: "Solana bounty", count: 5 })],
      },
      finalMessage("done"),
    ]);
    const result = await runToolLoop({
      transport,
      payer,
      ledger,
      graphId: "gr_test",
      input: "test",
      agent402BaseUrl: "https://agent402.tools",
      sessionId: "sess_test",
      maxRenders: 1,
      timeoutMs: 0,
    });
    assert.equal(result.status, "timeout");
    assert.equal(inner.calls.length, 0);
    assert.equal(result.receipts[0]?.errorCode, "timeout");
  });

  it("a kpass error before payment does not debit and does not stop the run", async () => {
    const inner = countingPayer(() => {
      throw new PayerError("kpass binary was not found.", false);
    });
    const ledger = BudgetLedger.fromUsd(0.25, 0.05, 0.01);
    const payer = new BudgetedPayer(inner, ledger, { sessionId: "sess_test" });
    const transport = new MockTransport([
      {
        id: "resp_1",
        status: "waiting_for_tool",
        output: [call("c1", "agent402_search", { tool: "search-lite", query: "Solana bounty", count: 5 })],
      },
      finalMessage("done"),
    ]);
    const result = await runToolLoop({
      transport,
      payer,
      ledger,
      graphId: "gr_test",
      input: "test",
      agent402BaseUrl: "https://agent402.tools",
      sessionId: "sess_test",
      maxRenders: 1,
      timeoutMs: 480_000,
    });
    assert.equal(result.status, "completed");
    assert.equal(ledger.stopped, false);
    assert.equal(result.spentUsd, 0);
    assert.equal(result.callsRefused, 1);
    assert.equal(result.receipts[0]?.outcome, "failed");
    assert.equal(result.receipts[0]?.errorCode, "payer_error");
    assert.equal(result.receipts[0]?.prePayment, true);
  });
});
