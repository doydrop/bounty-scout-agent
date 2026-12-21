import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  LEDGER_CONSOLE_GRAPH_ID,
  LEDGER_GRAPH_CONSOLE_URL,
  LEDGER_GRAPH_ID,
  MAIN_CONSOLE_GRAPH_ID,
  MAIN_GRAPH_CONSOLE_URL,
  MAIN_GRAPH_ID,
  graphNodeForTool,
  loadGraphPair,
  loadGraphSpec,
  validateGraphPair,
  validateGraphSpec,
  type GraphSpec,
} from "../src/graph/spec.js";

const mainPath = fileURLToPath(new URL("../graphs/bounty-scout-main.graph.json", import.meta.url));
const ledgerPath = fileURLToPath(new URL("../graphs/bounty-scout-ledger.graph.json", import.meta.url));

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("graph spec", () => {
  it("loads the console graphs: main has 22 nodes, ledger has 3", () => {
    const { main, ledger } = loadGraphPair(mainPath, ledgerPath);
    assert.equal(main.graphId, MAIN_GRAPH_ID);
    assert.equal(main.consoleUrl, MAIN_GRAPH_CONSOLE_URL);
    assert.equal(main.name, "Bounty Scout");
    assert.deepEqual(
      main.nodes.map((node) => node.id),
      [
        "ingest_criteria",
        "scout_plan",
        "search_cursor",
        "select_search_calls",
        "budget_gate",
        "paid_search",
        "scout_select",
        "enrichment_cursor",
        "select_enrichment_calls",
        "paid_enrich",
        "assess_enrichment_content",
        "eligibility_cursor",
        "enrichment_eligibility",
        "conditional_enrichment",
        "scout_score",
        "compute_deadline_status",
        "risk_cursor",
        "risk_tier",
        "apply_rules",
        "ledger",
        "check_digest_structure",
        "quality_check",
      ],
    );
    assert.deepEqual(
      main.nodes.map((node) => node.type),
      [
        "SCRIPT",
        "AGENT",
        "SCRIPT",
        "DECISION",
        "SCRIPT",
        "SCRIPT",
        "AGENT",
        "SCRIPT",
        "DECISION",
        "SCRIPT",
        "AGENT",
        "SCRIPT",
        "DECISION",
        "SCRIPT",
        "AGENT",
        "SCRIPT",
        "SCRIPT",
        "DECISION",
        "SCRIPT",
        "SCRIPT",
        "SCRIPT",
        "AGENT",
      ],
    );
    assert.deepEqual(
      main.edges.map((edge) => `${edge.from}->${edge.to}${edge.label ? `:${edge.label}` : ""}`),
      [
        "ingest_criteria->scout_plan",
        "scout_plan->search_cursor",
        "search_cursor->select_search_calls",
        "select_search_calls->search_cursor:more",
        "select_search_calls->budget_gate:done",
        "budget_gate->paid_search",
        "paid_search->scout_select",
        "scout_select->enrichment_cursor",
        "enrichment_cursor->select_enrichment_calls",
        "select_enrichment_calls->enrichment_cursor:more",
        "select_enrichment_calls->paid_enrich:done",
        "paid_enrich->assess_enrichment_content",
        "assess_enrichment_content->eligibility_cursor",
        "eligibility_cursor->enrichment_eligibility",
        "enrichment_eligibility->eligibility_cursor:more",
        "enrichment_eligibility->conditional_enrichment:done",
        "conditional_enrichment->scout_score",
        "scout_score->compute_deadline_status",
        "compute_deadline_status->risk_cursor",
        "risk_cursor->risk_tier",
        "risk_tier->risk_cursor:more",
        "risk_tier->apply_rules:done",
        "apply_rules->ledger",
        "ledger->check_digest_structure",
        "check_digest_structure->quality_check",
      ],
    );
    assert.deepEqual(
      main.nodes.filter((node) => node.paid).map((node) => node.id),
      ["paid_search", "paid_enrich", "conditional_enrichment"],
    );
    assert.equal(ledger.graphId, LEDGER_GRAPH_ID);
    assert.equal(ledger.consoleUrl, LEDGER_GRAPH_CONSOLE_URL);
    assert.equal(ledger.name, "Ledger");
    assert.deepEqual(
      ledger.nodes.map((node) => node.id),
      ["receipt_log", "stop_watch", "budget_guard"],
    );
    assert.deepEqual(
      ledger.edges.map((edge) => `${edge.from}->${edge.to}`),
      ["receipt_log->stop_watch", "stop_watch->budget_guard"],
    );
    assert.deepEqual(ledger.guards, ["paid_search", "paid_enrich", "conditional_enrichment"]);
  });

  it("records both console ids and marks inferred fields", () => {
    const { main, ledger } = loadGraphPair(mainPath, ledgerPath);
    // graphId is SERV's internal id; the URL id lives in consoleGraphId.
    assert.equal(main.graphId, MAIN_GRAPH_ID);
    assert.equal(main.graphId, "gr_c39c9b7708838a75");
    assert.equal(main.consoleGraphId, MAIN_CONSOLE_GRAPH_ID);
    assert.equal(main.consoleGraphId, "6b1010f7e160a7cb115e438b");
    assert.equal(ledger.graphId, LEDGER_GRAPH_ID);
    assert.equal(ledger.graphId, "gr_ab13b0d4d98157b4");
    assert.equal(ledger.consoleGraphId, LEDGER_CONSOLE_GRAPH_ID);
    assert.equal(ledger.consoleGraphId, "6b101719e160a7cb115e43a0");
    // Only the console-added cursor/decision nodes are still inferred
    // (their descriptions are completed from truncated canvas text and
    // their models are not in the prompt), plus quality_check, whose
    // model name is not stated in the prompt ("smaller LLM model").
    // The 10 prompt steps are confirmed verbatim from the Raw prompt,
    // including risk_tier's Jev model and the ledger step's description
    // from the prompt's Guard rules section.
    assert.deepEqual(
      main.nodes.filter((node) => node.inferred).map((node) => node.id),
      [
        "search_cursor",
        "select_search_calls",
        "enrichment_cursor",
        "select_enrichment_calls",
        "assess_enrichment_content",
        "eligibility_cursor",
        "enrichment_eligibility",
        "conditional_enrichment",
        "compute_deadline_status",
        "risk_cursor",
        "check_digest_structure",
        "quality_check",
      ],
    );
    // Both ledger steps are confirmed verbatim from the Raw prompt.
    assert.deepEqual(
      ledger.nodes.filter((node) => node.inferred).map((node) => node.id),
      [],
    );
  });

  it("rejects an edge to a node that does not exist", () => {
    const main = loadGraphSpec(mainPath);
    const broken = clone<GraphSpec>(main);
    broken.edges.push({ from: "quality_check", to: "no_such_node" });
    assert.throws(() => validateGraphSpec(broken), /edge to unknown node: no_such_node/);
  });

  it("rejects a duplicate node id", () => {
    const main = loadGraphSpec(mainPath);
    const broken = clone<GraphSpec>(main);
    const first = broken.nodes[0];
    assert.ok(first);
    broken.nodes.push({ ...first, step: 99 });
    assert.throws(() => validateGraphSpec(broken), /duplicate node id: ingest_criteria/);
  });

  it("rejects an AGENT node without a model", () => {
    const main = loadGraphSpec(mainPath);
    const broken = clone<GraphSpec>(main);
    const plan = broken.nodes.find((node) => node.id === "scout_plan");
    assert.ok(plan);
    plan.model = null;
    assert.throws(() => validateGraphSpec(broken), /AGENT node scout_plan needs a model/);
  });

  it("rejects a paid node the ledger does not guard", () => {
    const { main, ledger } = loadGraphPair(mainPath, ledgerPath);
    const unguarded = clone<GraphSpec>(ledger);
    unguarded.guards = ["paid_search", "paid_enrich"];
    assert.throws(() => validateGraphPair(main, unguarded), /paid node conditional_enrichment is not guarded/);
  });

  it("rejects a ledger guard that names an unknown main-graph node", () => {
    const { main, ledger } = loadGraphPair(mainPath, ledgerPath);
    const broken = clone<GraphSpec>(ledger);
    broken.guards = ["paid_search", "paid_enrich", "conditional_enrichment", "no_such_node"];
    assert.throws(() => validateGraphPair(main, broken), /ledger guards unknown main-graph node: no_such_node/);
  });

  it("rejects a spec file that is not valid JSON", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "scout-graph-"));
    const badPath = path.join(dir, "bad.graph.json");
    writeFileSync(badPath, "{ not json", "utf8");
    assert.throws(() => loadGraphSpec(badPath), /not valid JSON/);
  });

  it("maps paid tools to their console nodes, and nothing else", () => {
    assert.equal(graphNodeForTool("search-lite"), "paid_search");
    assert.equal(graphNodeForTool("search"), "paid_search");
    assert.equal(graphNodeForTool("search-news"), "paid_search");
    assert.equal(graphNodeForTool("meta"), "paid_enrich");
    assert.equal(graphNodeForTool("extract"), "paid_enrich");
    assert.equal(graphNodeForTool("render"), "conditional_enrichment");
    assert.equal(graphNodeForTool("pdf"), "conditional_enrichment");
    // Planner-rejected, never paid: no node.
    assert.equal(graphNodeForTool("answer"), undefined);
    assert.equal(graphNodeForTool("unknown-tool"), undefined);
  });
});
