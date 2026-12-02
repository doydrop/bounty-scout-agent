/**
 * The WAITING FOR TOOL loop.
 *
 * Drives one graph run: start it, execute every function_call the run asks
 * for through the budget-gated payer, submit the results as
 * function_call_output, and repeat until the run completes. The loop never
 * executes a tool the graph did not ask for, and never executes an unknown
 * tool — refusals are returned as outputs so the graph can finish scoring
 * with what it already has.
 *
 * Spending rules (all enforced by the BudgetedPayer + the deadline check
 * here, reusing the repo's own code):
 * - listPrice + $0.01 slack vs remaining; $0.05 per-transaction cap;
 *   $0.25 session cap (BudgetLedger / BudgetedPayer).
 * - 8-minute abort: after the deadline, no further paid call is executed;
 *   pending calls get a timeout refusal output instead.
 * - Session stop codes (session_total_exceeded, session_expired,
 *   session_not_found, insufficient_balance, ...) stop spending; the run
 *   keeps whatever it already collected.
 */
import type { BudgetedPayer, BudgetLedger } from "../kite/budget.js";
import { errorMessage } from "../secrets.js";
import type { SpendReceipt } from "../types.js";
import { TOOL_DEFINITIONS, executeToolCall, type ToolCallOutput } from "./tools.js";
import type { FunctionCallOutput, GraphRunResponse, GraphRunTransport } from "./transport.js";

export type ToolLoopStatus = "completed" | "timeout" | "failed";

export interface ToolLoopResult {
  status: ToolLoopStatus;
  responseId?: string;
  /** Final message text from the run, when it completed. */
  finalText?: string;
  receipts: SpendReceipt[];
  /** function_call items the loop executed (paid or refused). */
  callsExecuted: number;
  /** function_call items refused without execution (unknown tool / bad args). */
  callsRefused: number;
  spentUsd: number;
  remainingUsd: number;
  stoppedReason?: string;
  error?: string;
}

export interface RunToolLoopInput {
  transport: GraphRunTransport;
  payer: BudgetedPayer;
  ledger: BudgetLedger;
  graphId: string;
  input: string;
  agent402BaseUrl: string;
  sessionId?: string;
  maxRenders: number;
  /** 8 minutes by default (SCOUT_RUN_TIMEOUT_MS). */
  timeoutMs: number;
  /** Safety cap on tool rounds so a looping graph cannot run forever. */
  maxRounds?: number;
  now?: () => number;
  onReceipt?: (receipt: SpendReceipt) => void;
}

const DEFAULT_MAX_ROUNDS = 50;

function finalTextOf(resp: GraphRunResponse): string | undefined {
  const text = resp.output
    .filter((item) => item.type === "message")
    .map((item) => (item as { text?: string }).text ?? "")
    .join("\n")
    .trim();
  return text || undefined;
}

export async function runToolLoop(input: RunToolLoopInput): Promise<ToolLoopResult> {
  const now = input.now ?? (() => Date.now());
  const started = now();
  const deadline = started + input.timeoutMs;
  const maxRounds = input.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const receipts: SpendReceipt[] = [];
  let callsExecuted = 0;
  let callsRefused = 0;

  const collect = (out: ToolCallOutput) => {
    receipts.push(out.receipt);
    input.onReceipt?.(out.receipt);
    for (const extra of out.extraReceipts ?? []) {
      receipts.push(extra);
      input.onReceipt?.(extra);
    }
  };

  const snapshot = (): Pick<ToolLoopResult, "spentUsd" | "remainingUsd" | "stoppedReason"> => ({
    spentUsd: input.ledger.spentUsd(),
    remainingUsd: input.ledger.remainingUsd(),
    stoppedReason: input.ledger.stopped ? (input.ledger.stopReason ?? "session_stopped") : undefined,
  });

  let resp: GraphRunResponse;
  try {
    resp = await input.transport.startRun({
      graphId: input.graphId,
      input: input.input,
      tools: TOOL_DEFINITIONS,
    });
  } catch (err) {
    return {
      status: "failed",
      receipts,
      callsExecuted,
      callsRefused,
      ...snapshot(),
      error: errorMessage(err),
    };
  }

  let rounds = 0;
  // SERV does not persist responses for resumption by id, so the loop
  // replays the whole conversation on every turn: user message, each
  // response's output items, then the function_call_output items.
  const history: unknown[] = [{ role: "user", content: input.input }];
  while (resp.status === "waiting_for_tool") {
    rounds += 1;
    if (rounds > maxRounds) {
      return {
        status: "failed",
        responseId: resp.id,
        receipts,
        callsExecuted,
        callsRefused,
        ...snapshot(),
        error: `Tool loop exceeded ${maxRounds} rounds. Stopped without submitting more calls.`,
      };
    }
    const calls = resp.output.filter(
      (item): item is { type: "function_call"; call_id: string; name: string; arguments: string } =>
        item.type === "function_call",
    );
    if (calls.length === 0) break;
    for (const item of resp.output) {
      if (item.type === "function_call") {
        history.push({ type: "function_call", call_id: item.call_id, name: item.name, arguments: item.arguments });
      } else if (item.type === "message") {
        const text = (item as { text?: string }).text ?? "";
        if (text) history.push({ type: "message", role: "assistant", content: text });
      } else {
        history.push(item);
      }
    }

    let pastDeadline = false;
    const outputs: FunctionCallOutput[] = [];
    for (const call of calls) {
      // Re-checked per call: a slow call earlier in this round may have
      // pushed us past the deadline, and no paid call may start after it.
      // >= (not >): with timeoutMs 0 the deadline is already reached.
      pastDeadline = now() >= deadline;
      if (pastDeadline || input.ledger.stopped) {
        // No more paid execution. Return a refusal output so the graph can
        // finish with what it already collected, like runScout's skip-on-halt.
        const refusal: ToolCallOutput = {
          tool: call.name,
          ok: false,
          merchantStatus: 0,
          body: null,
          receipt: {
            id: `rct_refused_${Date.now()}`,
            ts: new Date().toISOString(),
            tool: call.name,
            url: "",
            method: "GET",
            idempotencyKey: "",
            outcome: "skipped_budget",
            errorCode: pastDeadline ? "timeout" : "session_stopped",
            detail: pastDeadline
              ? "Not sent. Run hit the 8-minute stop."
              : `Not sent. Spending stopped (${input.ledger.stopReason ?? "budget"}).`,
            merchantStatus: 0,
          },
        };
        callsRefused += 1;
        collect(refusal);
        outputs.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(refusal) });
        continue;
      }
      const out = await executeToolCall(
        input.payer,
        { agent402BaseUrl: input.agent402BaseUrl, sessionId: input.sessionId, maxRenders: input.maxRenders },
        call.name,
        call.arguments,
      );
      if (out.error) callsRefused += 1;
      else callsExecuted += 1;
      collect(out);
      outputs.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(out) });
    }
    if (pastDeadline) {
      return {
        status: "timeout",
        responseId: resp.id,
        receipts,
        callsExecuted,
        callsRefused,
        ...snapshot(),
        stoppedReason: "timeout",
      };
    }
    for (const out of outputs) history.push(out);
    try {
      resp = await input.transport.submitToolOutputs({
        input: history,
        tools: TOOL_DEFINITIONS,
      });
    } catch (err) {
      return {
        status: "failed",
        responseId: resp.id,
        receipts,
        callsExecuted,
        callsRefused,
        ...snapshot(),
        error: errorMessage(err),
      };
    }
  }

  if (resp.status === "failed") {
    return {
      status: "failed",
      responseId: resp.id,
      receipts,
      callsExecuted,
      callsRefused,
      ...snapshot(),
      error: "Graph run failed.",
    };
  }
  return {
    status: "completed",
    responseId: resp.id,
    finalText: finalTextOf(resp),
    receipts,
    callsExecuted,
    callsRefused,
    ...snapshot(),
  };
}
