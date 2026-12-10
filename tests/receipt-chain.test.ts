import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  blankReceipt,
  BudgetedPayer,
  BudgetLedger,
  chainReceipt,
  GENESIS_PREV_HASH,
  receiptHash,
  verifyReceiptChain,
} from "../src/kite/budget.js";
import { graphNodeForTool } from "../src/graph/spec.js";
import type { KitePayer, PaidRequest, PaidResult } from "../src/kite/types.js";
import type { SpendReceipt } from "../src/types.js";

function paidReceipt(tool: string, paidAmount: string): SpendReceipt {
  const receipt = blankReceipt({
    tool,
    url: `https://agent402.tools/api/${tool}?q=x`,
    method: "GET",
    outcome: "paid",
    listPriceUsd: 0.01,
  });
  receipt.paidAmount = paidAmount;
  receipt.paidAsset = "USDC";
  receipt.merchantStatus = 200;
  return receipt;
}

function chainOf(n: number): SpendReceipt[] {
  const receipts = [paidReceipt("search-lite", "0.008"), paidReceipt("search", "0.01"), paidReceipt("meta", "0.002")].slice(
    0,
    n,
  );
  let prev = GENESIS_PREV_HASH;
  for (const receipt of receipts) {
    chainReceipt(receipt, prev);
    prev = receipt.hash as string;
  }
  return receipts;
}

/** Index a chained receipt (noUncheckedIndexedAccess makes [] possibly undefined). */
function at(receipts: SpendReceipt[], i: number): SpendReceipt {
  const receipt = receipts[i];
  assert.ok(receipt, `receipt ${i} must exist`);
  return receipt;
}

describe("receipt hash chain", () => {
  it("links sequential receipts and verifies", () => {
    const receipts = chainOf(3);
    assert.equal(at(receipts, 0).prevHash, GENESIS_PREV_HASH);
    assert.equal(at(receipts, 1).prevHash, at(receipts, 0).hash);
    assert.equal(at(receipts, 2).prevHash, at(receipts, 1).hash);
    assert.equal(at(receipts, 0).hash, receiptHash(at(receipts, 0)));
    assert.deepEqual(verifyReceiptChain(receipts), { ok: true });
  });

  it("detects a tampered amount", () => {
    const receipts = chainOf(3);
    at(receipts, 1).paidAmount = "9.99";
    assert.deepEqual(verifyReceiptChain(receipts), { ok: false, index: 1, reason: "hash_mismatch" });
  });

  it("detects a tampered prevHash", () => {
    const receipts = chainOf(3);
    at(receipts, 2).prevHash = "f".repeat(64);
    assert.deepEqual(verifyReceiptChain(receipts), { ok: false, index: 2, reason: "prev_hash_mismatch" });
  });

  it("detects reordering", () => {
    const receipts = chainOf(3);
    assert.deepEqual(verifyReceiptChain([at(receipts, 1), at(receipts, 0), at(receipts, 2)]), {
      ok: false,
      index: 0,
      reason: "prev_hash_mismatch",
    });
  });

  it("an empty chain verifies", () => {
    assert.deepEqual(verifyReceiptChain([]), { ok: true });
  });

  it("BudgetedPayer chains dry-run receipts, including refused ones", async () => {
    const inner: KitePayer = {
      async remainingBudgetUsd() {
        return 1;
      },
      async execute(next: PaidRequest): Promise<PaidResult> {
        const receipt = blankReceipt({
          tool: "search",
          url: next.url,
          method: next.method,
          outcome: "paid",
          idempotencyKey: next.idempotencyKey,
          listPriceUsd: 0.01,
        });
        receipt.paidAmount = "0.01";
        receipt.paidAsset = "USDC";
        receipt.merchantStatus = 200;
        return { ok: true, merchantStatus: 200, body: {}, receipt, raw: null };
      },
    };
    const ledger = BudgetLedger.fromUsd(0.25, 0.05, 0.01);
    const gate = new BudgetedPayer(inner, ledger);
    const first = await gate.execute({
      url: "https://agent402.tools/api/search-lite?q=one",
      method: "GET",
      idempotencyKey: "11111111-1111-4111-8111-111111111111",
    });
    const second = await gate.execute({
      url: "https://agent402.tools/api/search?q=two",
      method: "GET",
      idempotencyKey: "22222222-2222-4222-8222-222222222222",
    });
    // Not an allowlisted tool: refused before any spend, still chained.
    const third = await gate.execute({
      url: "https://example.com/not-a-tool",
      method: "GET",
      idempotencyKey: "33333333-3333-4333-8333-333333333333",
    });
    const receipts = [first.receipt, second.receipt, third.receipt];
    assert.equal(third.receipt.outcome, "skipped_budget");
    assert.equal(at(receipts, 0).prevHash, GENESIS_PREV_HASH);
    assert.equal(at(receipts, 1).prevHash, at(receipts, 0).hash);
    assert.equal(at(receipts, 2).prevHash, at(receipts, 1).hash);
    assert.deepEqual(verifyReceiptChain(receipts), { ok: true });
  });

  it("chains payer receipts interleaved with linked refusals, in record order", async () => {
    const inner: KitePayer = {
      async remainingBudgetUsd() {
        return 1;
      },
      async execute(next: PaidRequest): Promise<PaidResult> {
        const receipt = blankReceipt({
          tool: "search",
          url: next.url,
          method: next.method,
          outcome: "paid",
          idempotencyKey: next.idempotencyKey,
          listPriceUsd: 0.01,
        });
        receipt.paidAmount = "0.01";
        receipt.paidAsset = "USDC";
        receipt.merchantStatus = 200;
        return { ok: true, merchantStatus: 200, body: {}, receipt, raw: null };
      },
    };
    const ledger = BudgetLedger.fromUsd(0.25, 0.05, 0.01);
    const gate = new BudgetedPayer(inner, ledger, {
      graphId: "graph-test",
      graphNode: graphNodeForTool,
    });
    // A planner refusal never reaches execute(): the runner builds it
    // directly and links it through the payer, in record order.
    const refusedAnswer = blankReceipt({
      tool: "answer",
      url: "https://agent402.tools/api/answer",
      method: "GET",
      outcome: "skipped_budget",
      errorCode: "planner_rejected",
      detail: "Above the per-transaction cap.",
    });
    gate.linkReceipt(refusedAnswer);
    const first = await gate.execute({
      url: "https://agent402.tools/api/search-lite?q=one",
      method: "GET",
      idempotencyKey: "55555555-5555-4555-8555-555555555555",
    });
    const refusedExtract = blankReceipt({
      tool: "extract",
      url: "https://example.com/likely-drain",
      method: "GET",
      outcome: "skipped_budget",
      errorCode: "planner_rejected",
      detail: "Do not pay to extract a likely drain page.",
    });
    gate.linkReceipt(refusedExtract);
    const second = await gate.execute({
      url: "https://agent402.tools/api/search?q=two",
      method: "GET",
      idempotencyKey: "66666666-6666-4666-8666-666666666666",
    });
    const receipts = [refusedAnswer, first.receipt, refusedExtract, second.receipt];
    assert.deepEqual(verifyReceiptChain(receipts), { ok: true });
    // A refusal carries the would-be execution node of its tool.
    assert.equal(refusedAnswer.graphNode, undefined);
    assert.equal(refusedExtract.graphNode, "paid_enrich");
  });

  it("stamps the graph context when the caller configures it", async () => {
    const inner: KitePayer = {
      async remainingBudgetUsd() {
        return 1;
      },
      async execute(next: PaidRequest): Promise<PaidResult> {
        const receipt = blankReceipt({
          tool: "search",
          url: next.url,
          method: next.method,
          outcome: "paid",
          idempotencyKey: next.idempotencyKey,
          listPriceUsd: 0.01,
        });
        receipt.paidAmount = "0.01";
        return { ok: true, merchantStatus: 200, body: {}, receipt, raw: null };
      },
    };
    const ledger = BudgetLedger.fromUsd(0.25, 0.05, 0.01);
    // Placeholder ids: the mechanism only. Real graph/node ids come
    // from the console graph and are wired by the caller.
    const gate = new BudgetedPayer(inner, ledger, {
      graphId: "graph-test",
      graphNode: (tool) => (tool === "search" ? "node-test-search" : undefined),
    });
    const result = await gate.execute({
      url: "https://agent402.tools/api/search?q=one",
      method: "GET",
      idempotencyKey: "44444444-4444-4444-8444-444444444444",
    });
    assert.equal(result.receipt.graphId, "graph-test");
    assert.equal(result.receipt.graphNode, "node-test-search");
    assert.equal(result.receipt.prevHash, GENESIS_PREV_HASH);
    assert.deepEqual(verifyReceiptChain([result.receipt]), { ok: true });
  });
});
