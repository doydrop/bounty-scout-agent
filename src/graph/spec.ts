import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * The two console graphs, as exported from console.openserv.ai.
 * The JSON files under graphs/ are the source of truth for nodes and
 * edges; these ids are the stable handles the code stamps on receipts,
 * and the spec test asserts the files agree with them.
 *
 * graphId is SERV's internal id (gr_...), the same id the tool-runner
 * uses; consoleGraphId is the id in the console URL (?graph=...).
 */
export const MAIN_GRAPH_ID = "gr_c39c9b7708838a75";
export const LEDGER_GRAPH_ID = "gr_ab13b0d4d98157b4";
export const MAIN_CONSOLE_GRAPH_ID = "6b1010f7e160a7cb115e438b";
export const LEDGER_CONSOLE_GRAPH_ID = "6b101719e160a7cb115e43a0";
export const MAIN_GRAPH_CONSOLE_URL =
  "https://console.openserv.ai/graphs?graph=6b1010f7e160a7cb115e438b";
export const LEDGER_GRAPH_CONSOLE_URL =
  "https://console.openserv.ai/graphs?graph=6b101719e160a7cb115e43a0";

export const GraphNodeTypeSchema = z.enum(["SCRIPT", "AGENT", "DECISION"]);
export type GraphNodeType = z.infer<typeof GraphNodeTypeSchema>;

export const GraphNodeSchema = z.object({
  /** Step id, exactly as named in the console graph. */
  id: z.string().min(1),
  /** Build order in the console graph (1-based). */
  step: z.number().int().positive(),
  type: GraphNodeTypeSchema,
  /** LLM / decision model, or null for plain code steps. */
  model: z.string().min(1).nullable(),
  /** True when this step executes a paid Agent402 call. */
  paid: z.boolean().default(false),
  reasoningEffort: z.string().min(1).optional(),
  description: z.string().min(1),
  /** True when any content of this node (model, description tail) is
   * inferred rather than read directly from the console. */
  inferred: z.boolean().optional(),
});
export type GraphNode = z.infer<typeof GraphNodeSchema>;

export const GraphEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  /** Branch label on a decision's outputs ("more" loops back, "done" proceeds). */
  label: z.string().min(1).optional(),
});
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

export const GraphSpecSchema = z.object({
  graphId: z.string().min(1),
  /** The id in the console URL (?graph=...). */
  consoleGraphId: z.string().min(1).optional(),
  name: z.string().min(1),
  consoleUrl: z.string().url(),
  description: z.string().min(1),
  nodes: z.array(GraphNodeSchema).min(1),
  edges: z.array(GraphEdgeSchema),
  /** The ledger graph that guards this graph's paid nodes. */
  ledgerGraphId: z.string().min(1).optional(),
  /** The graph whose paid nodes this ledger guards. */
  guardsGraphId: z.string().min(1).optional(),
  /** Paid node ids (in the guarded graph) this ledger watches. */
  guards: z.array(z.string().min(1)).optional(),
});
export type GraphSpec = z.infer<typeof GraphSpecSchema>;

/**
 * Agent402 tool id -> console node that executes it. Only paid tools
 * map to a node; `answer` is planner-rejected (above the per-tx cap)
 * and never reaches a payer, so it maps to nothing.
 */
const TOOL_TO_GRAPH_NODE: Record<string, string> = {
  "search-lite": "paid_search",
  search: "paid_search",
  "search-news": "paid_search",
  meta: "paid_enrich",
  extract: "paid_enrich",
  render: "conditional_enrichment",
  pdf: "conditional_enrichment",
};

export function graphNodeForTool(tool: string): string | undefined {
  return TOOL_TO_GRAPH_NODE[tool];
}

function fail(message: string): never {
  throw new Error(`Invalid graph spec: ${message}`);
}

/**
 * Structural checks zod cannot express: unique node ids and steps,
 * edges that point at real nodes, no self-edges, and a model exactly
 * where the console puts one (AGENT steps need one, SCRIPT steps
 * must not have one).
 */
export function validateGraphSpec(spec: GraphSpec): GraphSpec {
  const ids = new Set<string>();
  const steps = new Set<number>();
  for (const node of spec.nodes) {
    if (ids.has(node.id)) fail(`duplicate node id: ${node.id}`);
    ids.add(node.id);
    if (steps.has(node.step)) fail(`duplicate step: ${node.step} (node ${node.id})`);
    steps.add(node.step);
    if (node.type === "AGENT" && node.model === null) {
      fail(`AGENT node ${node.id} needs a model`);
    }
    if (node.type === "SCRIPT" && node.model !== null) {
      fail(`SCRIPT node ${node.id} must not have a model`);
    }
  }
  for (const edge of spec.edges) {
    if (!ids.has(edge.from)) fail(`edge from unknown node: ${edge.from}`);
    if (!ids.has(edge.to)) fail(`edge to unknown node: ${edge.to}`);
    if (edge.from === edge.to) fail(`self-edge on node: ${edge.from}`);
  }
  return spec;
}

/**
 * Cross-graph checks: the main graph's paid nodes must all be guarded
 * by the ledger, the ledger's guard list must name real main-graph
 * nodes, and the two graphs must reference each other.
 */
export function validateGraphPair(main: GraphSpec, ledger: GraphSpec): { main: GraphSpec; ledger: GraphSpec } {
  validateGraphSpec(main);
  validateGraphSpec(ledger);
  if (main.ledgerGraphId !== ledger.graphId) {
    fail(`main graph ledgerGraphId ${main.ledgerGraphId ?? "(missing)"} != ledger graphId ${ledger.graphId}`);
  }
  if (ledger.guardsGraphId !== main.graphId) {
    fail(`ledger guardsGraphId ${ledger.guardsGraphId ?? "(missing)"} != main graphId ${main.graphId}`);
  }
  const mainIds = new Set(main.nodes.map((node) => node.id));
  const guarded = new Set(ledger.guards ?? []);
  for (const node of main.nodes) {
    if (node.paid && !guarded.has(node.id)) {
      fail(`paid node ${node.id} is not guarded by the ledger graph`);
    }
  }
  for (const guardedId of guarded) {
    if (!mainIds.has(guardedId)) {
      fail(`ledger guards unknown main-graph node: ${guardedId}`);
    }
  }
  return { main, ledger };
}

/** Read a graph JSON file, parse it, and validate it. */
export function loadGraphSpec(path: string): GraphSpec {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`Cannot read graph spec at ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Graph spec at ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = GraphSpecSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`Graph spec at ${path} failed validation: ${parsed.error.message}`);
  }
  return validateGraphSpec(parsed.data);
}

/** Load the main + ledger pair and cross-validate them. */
export function loadGraphPair(
  mainPath: string,
  ledgerPath: string,
): { main: GraphSpec; ledger: GraphSpec } {
  const main = loadGraphSpec(mainPath);
  const ledger = loadGraphSpec(ledgerPath);
  return validateGraphPair(main, ledger);
}
