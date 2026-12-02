/**
 * Transport for a console graph run: start it, and submit tool outputs
 * until it finishes.
 *
 * VERIFIED (public docs):
 * - SERV Reasoning is OpenAI-compatible at https://inference-api.openserv.ai/v1
 *   with endpoints /v1/chat/completions, /v1/responses, /v1/messages
 *   (docs.openserv.ai changelog: "SDK Integration reference ... three SERV
 *   endpoints"). Auth is `Authorization: Bearer <OPENSERV_API_KEY>`.
 * - The Responses API tool loop is the documented protocol that matches the
 *   console docs' vocabulary exactly: POST /v1/responses with `model`,
 *   `input` and `tools`; the response `output` array carries `function_call`
 *   items (name + JSON arguments + call_id); the app executes the call and
 *   submits a `function_call_output` item (same call_id, string output).
 *   SERV does NOT persist responses: resuming with `previous_response_id`
 *   fails (previous_response_not_found), so the runner replays the full
 *   conversation as `input` on every turn instead. A run that needs a tool
 *   pauses with WAITING FOR TOOL in the console.
 *
 * NOT VERIFIED — the one open gap (see TOOL-RUNNER.md):
 * - No public endpoint documents how a console-saved graph (e.g.
 *   gr_c39c9b7708838a75) is invoked by ID through any API. The console's
 *   "Run graph" button presumably calls an internal console API that is not
 *   public. The ResponsesApiTransport below therefore attaches the graph id
 *   as `metadata.serv_graph_id` and labels the run with it, but that does
 *   NOT prove the saved graph executes. Before any live run, the real run
 *   endpoint must be confirmed by inspecting the console's own network
 *   traffic when "Run graph" is clicked, and passed in as SERV_GRAPH_RUN_URL.
 * - The runner FAILS CLOSED on this: live mode refuses to start unless
 *   SERV_GRAPH_RUN_URL is explicitly set (see cli.ts).
 */
import { errorMessage } from "../secrets.js";
import type { ToolDefinition } from "./tools.js";

export type ResponseItem =
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "message"; text: string }
  | { type: string; [key: string]: unknown };

export type GraphRunStatus = "completed" | "waiting_for_tool" | "failed" | "incomplete";

export interface GraphRunResponse {
  id: string;
  status: GraphRunStatus;
  output: ResponseItem[];
  /** Raw response body (secrets stripped by the caller when logged). */
  raw?: unknown;
}

export interface FunctionCallOutput {
  type: "function_call_output";
  call_id: string;
  output: string;
}

export interface GraphRunTransport {
  startRun(input: { graphId: string; input: string; tools: readonly ToolDefinition[] }): Promise<GraphRunResponse>;
  /**
   * Submit tool results and continue the run. SERV does not persist
   * responses for resumption by id (previous_response_id returns
   * previous_response_not_found), so the caller replays the full
   * conversation as `input` instead.
   */
  submitToolOutputs(input: {
    input: readonly unknown[];
    tools: readonly ToolDefinition[];
  }): Promise<GraphRunResponse>;
  /** No-cost auth check (GET /v1/models). Throws on 401 / network failure. */
  verifyAuth(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toResponseItem(item: unknown): ResponseItem | null {
  if (!isRecord(item) || typeof item.type !== "string") return null;
  if (item.type === "function_call") {
    if (typeof item.call_id !== "string" || typeof item.name !== "string") return null;
    return {
      type: "function_call",
      call_id: item.call_id,
      name: item.name,
      arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
    };
  }
  if (item.type === "message") {
    const content = item.content;
    const text = Array.isArray(content)
      ? content
          .filter((part) => isRecord(part) && part.type === "output_text" && typeof part.text === "string")
          .map((part) => (part as { text: string }).text)
          .join("")
      : typeof content === "string"
        ? content
        : "";
    return { type: "message", text };
  }
  return { type: item.type, ...item };
}

export function parseResponsesBody(body: unknown): GraphRunResponse {
  if (!isRecord(body) || typeof body.id !== "string") {
    throw new Error("SERV responses body was not a response object.");
  }
  const output = Array.isArray(body.output)
    ? body.output.map(toResponseItem).filter((item): item is ResponseItem => item !== null)
    : [];
  const hasCalls = output.some((item) => item.type === "function_call");
  const rawStatus = typeof body.status === "string" ? body.status : "";
  let status: GraphRunStatus = "incomplete";
  if (hasCalls) status = "waiting_for_tool";
  else if (rawStatus === "completed") status = "completed";
  else if (rawStatus === "failed" || rawStatus === "cancelled") status = "failed";
  return { id: body.id, status, output, raw: body };
}

/**
 * Responses-API transport.
 *
 * `runUrl` is the FULL run endpoint. It defaults to
 * `${baseUrl}/v1/responses` — the documented OpenAI-compatible endpoint —
 * but that default does NOT invoke a saved console graph by id (unverified).
 * Live mode requires the operator to set SERV_GRAPH_RUN_URL to the endpoint
 * confirmed against the live console.
 */
/**
 * SERV's Responses API requires a system prompt on the request
 * (`instructions` field). Without it the run is rejected with HTTP 400
 * ("A system prompt is required"). The same prompt is sent on every
 * turn so a resumed request never loses it.
 */
const SCOUT_INSTRUCTIONS =
  "You are Bounty Scout, an agent that finds and scores crypto bounties, " +
  "contests, and short paid gigs. Use only the provided tools to search, " +
  "fetch metadata, and extract pages. Stay within the stated budget and " +
  "per-transaction cap, and finish with a short ranked digest of the best opportunities.";

export class ResponsesApiTransport implements GraphRunTransport {
  constructor(
    private readonly opts: {
      runUrl: string;
      modelsUrl: string;
      apiKey: string;
      model: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  private fetchImpl(): typeof fetch {
    return this.opts.fetchImpl ?? fetch;
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json" };
  }

  private async post(body: Record<string, unknown>): Promise<GraphRunResponse> {
    let res: Response;
    try {
      res = await this.fetchImpl()(this.opts.runUrl, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(`SERV run request failed: ${errorMessage(err, [this.opts.apiKey])}`);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `SERV run request failed (HTTP ${res.status}): ${errorMessage(new Error(text.slice(0, 500)), [this.opts.apiKey])}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("SERV run response was not JSON.");
    }
    return parseResponsesBody(parsed);
  }

  async startRun(input: { graphId: string; input: string; tools: readonly ToolDefinition[] }): Promise<GraphRunResponse> {
    return this.post({
      model: this.opts.model,
      instructions: SCOUT_INSTRUCTIONS,
      input: input.input,
      tools: input.tools,
      store: true,
      metadata: { serv_graph_id: input.graphId },
    });
  }

  async submitToolOutputs(input: {
    input: readonly unknown[];
    tools: readonly ToolDefinition[];
  }): Promise<GraphRunResponse> {
    return this.post({
      model: this.opts.model,
      instructions: SCOUT_INSTRUCTIONS,
      input: input.input,
      tools: input.tools,
      store: true,
    });
  }

  async verifyAuth(): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchImpl()(this.opts.modelsUrl, { headers: { Authorization: `Bearer ${this.opts.apiKey}` } });
    } catch (err) {
      throw new Error(`SERV auth check failed: ${errorMessage(err, [this.opts.apiKey])}`);
    }
    if (!res.ok) {
      throw new Error(`SERV rejected the API key (HTTP ${res.status}). Check OPENSERV_API_KEY.`);
    }
  }
}

/** Scripted transport for offline tests and dry-run. No network, no spend. */
export class MockTransport implements GraphRunTransport {
  private index = 0;
  private counter = 0;

  constructor(private readonly turns: GraphRunResponse[]) {}

  async startRun(): Promise<GraphRunResponse> {
    const turn = this.turns[this.index++];
    if (!turn) throw new Error("MockTransport ran out of scripted turns (startRun).");
    return { ...turn, id: turn.id || `resp_mock_${++this.counter}` };
  }

  async submitToolOutputs(_input: { input: readonly unknown[]; tools: readonly ToolDefinition[] }): Promise<GraphRunResponse> {
    void _input;
    const turn = this.turns[this.index++];
    if (!turn) throw new Error("MockTransport ran out of scripted turns (submitToolOutputs).");
    return { ...turn, id: turn.id || `resp_mock_${++this.counter}` };
  }

  async verifyAuth(): Promise<void> {
    return;
  }
}
