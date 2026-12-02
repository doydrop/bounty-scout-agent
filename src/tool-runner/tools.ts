/**
 * Tool definitions the console graph's Agent steps call.
 *
 * These are the ONLY paid tools the runner will execute. The list is
 * deliberately small: one tool per paid node family in the graph
 * (paid_search -> agent402_search, paid_enrich -> agent402_meta /
 * agent402_extract). Prices come from the repo's TOOL_CATALOG, whose source
 * of truth is the README (Agent402 pricing, 11 Nov 2026):
 * search-lite $0.008, search $0.01, search-news $0.01, meta $0.002,
 * extract $0.01, render $0.01, pdf $0.01.
 *
 * `answer` ($0.08) is NOT a tool here: it is above the $0.05
 * per-transaction cap, so the budget gate would refuse it anyway, and the
 * planner rejects it. Any function_call naming anything else is refused
 * without execution.
 */
import { buildToolRequest } from "../tools/agent402.js";
import { pageIsThin } from "../scout/candidates.js";
import { toolById } from "../tools/catalog.js";
import type { KitePayer, PaidRequest } from "../kite/types.js";
import type { SpendReceipt } from "../types.js";
import { errorMessage } from "../secrets.js";

export interface ToolParameterSchema {
  type: "object";
  properties: Record<string, unknown>;
  required: string[];
  additionalProperties: false;
}

export interface ToolDefinition {
  type: "function";
  name: string;
  description: string;
  parameters: ToolParameterSchema;
  strict: boolean;
  /**
   * Fields parseToolCall enforces before execution. This is deliberately
   * narrower than parameters.required: SERV's strict mode requires EVERY
   * declared property to be listed in required, so the schema lists them
   * all — but the runner must still accept calls that omit the optional
   * ones (dry-run fixtures, and any model that leaves them out).
   */
  execRequired: readonly string[];
}

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    type: "function",
    name: "agent402_search",
    description:
      "Paid web search through Agent402 via the Kite Passport session. " +
      "Use for the graph's paid_search step. Price is charged per call " +
      "(search-lite $0.008, search $0.01, search-news $0.01) and enforced " +
      "by the budget gate before anything is sent.",
    parameters: {
      type: "object",
      properties: {
        tool: {
          type: "string",
          enum: ["search-lite", "search", "search-news"],
          description: "Which Agent402 search tool to call.",
        },
        // Strict mode allows only a small set of schema keywords, so the
        // numeric/string limits live in the descriptions (and are enforced
        // again by buildToolRequest), not as maxLength/minimum/maximum.
        query: { type: "string", description: "Search query, max 400 characters." },
        count: { type: "integer", description: "Result count (search-lite max 5, search max 20, search-news max 50)." },
        freshness: { type: "string", enum: ["pd", "pw", "pm", "py"], description: "Freshness window: day, week, month, year." },
        country: { type: "string", description: "Country code for search-news (max 8 characters)." },
      },
      // SERV strict mode: every declared property must be in required.
      required: ["tool", "query", "count", "freshness", "country"],
      additionalProperties: false,
    },
    strict: true,
    execRequired: ["tool", "query"],
  },
  {
    type: "function",
    name: "agent402_meta",
    description:
      "Paid metadata lookup for one URL through Agent402 via the Kite Passport session. " +
      "Use for the graph's paid_enrich step. Price $0.002 per call.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute public http(s) URL to look up." },
      },
      required: ["url"],
      additionalProperties: false,
    },
    strict: true,
    execRequired: ["url"],
  },
  {
    type: "function",
    name: "agent402_extract",
    description:
      "Paid full-text extract of one URL through Agent402 via the Kite Passport session. " +
      "Use for the graph's paid_enrich step. Price $0.01 per call. " +
      "PDF URLs are fetched with the pdf tool instead ($0.01). If the extract " +
      "returns an empty JS shell, the runner follows up with a render call ($0.01).",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute public http(s) URL to extract." },
      },
      required: ["url"],
      additionalProperties: false,
    },
    strict: true,
    execRequired: ["url"],
  },
] as const;

const BY_NAME = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

export function toolDefinitionByName(name: string): ToolDefinition | undefined {
  return BY_NAME.get(name);
}

export interface ToolCallInput {
  tool: string;
  query?: string;
  count?: number;
  freshness?: string;
  country?: string;
  url?: string;
}

export interface ToolCallOutput {
  tool: string;
  ok: boolean;
  merchantStatus: number;
  /** Merchant response body (search results / page markdown / metadata). */
  body: unknown;
  receipt: SpendReceipt;
  /** Extra receipts, e.g. a render follow-up after a thin extract. */
  extraReceipts?: SpendReceipt[];
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and minimally validate one function_call's arguments. Never executes. */
export function parseToolCall(name: string, rawArguments: string): { input: ToolCallInput; error?: undefined } | { input?: undefined; error: string } {
  const def = toolDefinitionByName(name);
  if (!def) return { error: `unknown_tool: "${name}" is not a paid tool. Refused without execution.` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return { error: `bad_arguments: arguments for "${name}" are not valid JSON.` };
  }
  if (!isRecord(parsed)) return { error: `bad_arguments: arguments for "${name}" must be a JSON object.` };
  // Execution-time required fields only (see execRequired): the schema's
  // `required` lists every property for SERV strict mode, but the runner
  // must still accept calls that omit the optional ones.
  for (const required of def.execRequired) {
    if (parsed[required] === undefined || parsed[required] === "") {
      return { error: `bad_arguments: "${name}" requires "${required}".` };
    }
  }
  if (name === "agent402_search") {
    const tool = parsed.tool;
    if (tool !== "search-lite" && tool !== "search" && tool !== "search-news") {
      return { error: `bad_arguments: "tool" must be search-lite, search, or search-news.` };
    }
    if (typeof parsed.query !== "string" || !parsed.query.trim()) {
      return { error: `bad_arguments: "query" must be a non-empty string.` };
    }
  }
  if ((name === "agent402_meta" || name === "agent402_extract") && typeof parsed.url !== "string") {
    return { error: `bad_arguments: "url" must be a string.` };
  }
  return {
    input: {
      tool: name === "agent402_search" ? String(parsed.tool) : name === "agent402_meta" ? "meta" : "extract",
      query: typeof parsed.query === "string" ? parsed.query : undefined,
      count: typeof parsed.count === "number" ? parsed.count : undefined,
      freshness: typeof parsed.freshness === "string" ? parsed.freshness : undefined,
      country: typeof parsed.country === "string" ? parsed.country : undefined,
      url: typeof parsed.url === "string" ? parsed.url : undefined,
    },
  };
}

/**
 * Execute one tool call through the (budget-gated) payer.
 * The payer is a BudgetedPayer, so the gate runs before anything is sent:
 * listPrice + $0.01 slack vs remaining, $0.05 per-transaction cap, $0.25
 * session cap. A refused call returns its skipped_budget receipt and the
 * inner payer is never invoked.
 */
export async function executeToolCall(
  payer: KitePayer,
  opts: { agent402BaseUrl: string; sessionId?: string; maxRenders: number },
  name: string,
  rawArguments: string,
): Promise<ToolCallOutput> {
  const parsed = parseToolCall(name, rawArguments);
  if (parsed.error || !parsed.input) {
    return {
      tool: name,
      ok: false,
      merchantStatus: 0,
      body: null,
      receipt: {
        id: `rct_refused_${Date.now()}`,
        ts: new Date().toISOString(),
        tool: name,
        url: "",
        method: "GET",
        idempotencyKey: "",
        outcome: "skipped_budget",
        errorCode: parsed.error?.startsWith("unknown_tool") ? "unknown_tool" : "bad_arguments",
        detail: parsed.error,
        merchantStatus: 0,
      },
      error: parsed.error,
    };
  }
  const input = parsed.input;
  let req: PaidRequest;
  try {
    // .pdf URLs are fetched with the pdf tool, exactly like the scout loop.
    const toolName =
      input.tool === "extract" && (input.url ?? "").toLowerCase().split("?")[0]?.endsWith(".pdf")
        ? "pdf"
        : input.tool;
    req = buildToolRequest(opts.agent402BaseUrl, { ...input, tool: toolName }, opts.sessionId);
  } catch (err) {
    return {
      tool: input.tool,
      ok: false,
      merchantStatus: 0,
      body: null,
      receipt: {
        id: `rct_refused_${Date.now()}`,
        ts: new Date().toISOString(),
        tool: input.tool,
        url: input.url ?? "",
        method: "GET",
        idempotencyKey: "",
        outcome: "skipped_budget",
        errorCode: "bad_request",
        detail: errorMessage(err),
        merchantStatus: 0,
      },
      error: errorMessage(err),
    };
  }
  let result: Awaited<ReturnType<KitePayer["execute"]>>;
  try {
    result = await payer.execute(req);
  } catch (err) {
    // The BudgetedPayer already converts debiting failures into failed
    // receipts. What reaches here is a non-debit setup error (kpass missing,
    // no session id): return it as a failed output so the graph sees the
    // failure as data instead of the runner crashing mid-loop. Nothing was
    // spent and the ledger is not stopped.
    const message = errorMessage(err);
    return {
      tool: input.tool,
      ok: false,
      merchantStatus: 0,
      body: null,
      receipt: {
        id: `rct_refused_${Date.now()}`,
        ts: new Date().toISOString(),
        tool: input.tool,
        url: req.url,
        method: req.method,
        idempotencyKey: req.idempotencyKey,
        outcome: "failed",
        errorCode: "payer_error",
        detail: message,
        prePayment: true,
        merchantStatus: 0,
      },
      error: message,
    };
  }
  const output: ToolCallOutput = {
    tool: result.receipt.tool,
    ok: result.ok,
    merchantStatus: result.merchantStatus,
    body: result.body,
    receipt: result.receipt,
  };
  // Thin JS shell: follow up with a render call, mirroring runScout's enrich().
  if (
    input.tool === "extract" &&
    result.receipt.outcome === "paid" &&
    pageIsThin(result.body) &&
    opts.maxRenders > 0 &&
    input.url
  ) {
    const renderTool = toolById("render");
    if (renderTool) {
      const renderReq = buildToolRequest(
        opts.agent402BaseUrl,
        { tool: "render", url: input.url },
        opts.sessionId,
      );
      const rendered = await payer.execute(renderReq);
      output.extraReceipts = [rendered.receipt];
      if (rendered.ok && rendered.body != null) output.body = rendered.body;
    }
  }
  return output;
}
