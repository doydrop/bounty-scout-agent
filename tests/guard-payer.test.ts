import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BudgetedPayer, BudgetLedger, blankReceipt, chainReceipt, verifyReceiptChain, GENESIS_PREV_HASH } from "../src/kite/budget.js";
import type { KitePayer, PaidRequest, PaidResult } from "../src/kite/types.js";
import type { SpendReceipt } from "../src/types.js";

function countingInner(): KitePayer & { calls: PaidRequest[] } {
  const calls: PaidRequest[] = [];
  return {
    calls,
    async remainingBudgetUsd() { return 0; },
    async execute(req) {
      calls.push(req);
      const receipt = blankReceipt({
        tool: "search", url: req.url, method: req.method, outcome: "paid",
        idempotencyKey: req.idempotencyKey, listPriceUsd: 0.01,
      });
      receipt.paidAmount = "0.01";
      return { ok: true, merchantStatus: 200, body: {}, raw: null, receipt } satisfies PaidResult;
    },
  };
}

const guard = { dailyCapUsd: 1, dailySpentUsd: 0, minRoiScore: 3, roiGateEnabled: true, mode: "dry-run" as const };
const searchReq = (key: string): PaidRequest => ({
  url: "https://agent402.tools/api/search?q=x", method: "GET", idempotencyKey: key,
});

describe("BudgetedPayer guard", () => {
  it("BLOCK over run cap: inner not called, receipt chained", async () => {
    const inner = countingInner();
    const payer = new BudgetedPayer(inner, BudgetLedger.fromUsd(0.015, 0.05, 0.01), { guard });
    const result = await payer.execute(searchReq("k1"));
    assert.equal(inner.calls.length, 0);
    assert.equal(result.receipt.outcome, "skipped_budget");
    assert.equal(result.receipt.guardVerdict, "BLOCK");
    assert.equal(result.receipt.errorCode, "over_run_cap");
    assert.equal(verifyReceiptChain([result.receipt]).ok, true);
  });
  it("BLOCK over daily cap while run cap is fine", async () => {
    const inner = countingInner();
    const payer = new BudgetedPayer(inner, BudgetLedger.fromUsd(0.25, 0.05, 0.01), {
      guard: { ...guard, dailySpentUsd: 0.995 },
    });
    const result = await payer.execute(searchReq("k2"));
    assert.equal(inner.calls.length, 0);
    assert.equal(result.receipt.errorCode, "over_daily_cap");
  });
  it("BLOCK over per-tx cap", async () => {
    const inner = countingInner();
    const payer = new BudgetedPayer(inner, BudgetLedger.fromUsd(0.25, 0.005, 0.01), { guard });
    const result = await payer.execute(searchReq("k3"));
    assert.equal(inner.calls.length, 0);
    assert.equal(result.receipt.errorCode, "exceeds_per_tx_cap");
  });
  it("SKIP low-ROI enrichment: not sent, not debited", async () => {
    const inner = countingInner();
    const ledger = BudgetLedger.fromUsd(0.25, 0.05, 0.01);
    const payer = new BudgetedPayer(inner, ledger, { guard });
    const result = await payer.execute({
      url: "https://agent402.tools/api/extract", method: "POST",
      idempotencyKey: "k4", context: { roiScore: 1 },
    });
    assert.equal(inner.calls.length, 0);
    assert.equal(ledger.spentMicro, 0);
    assert.deepEqual([result.receipt.guardVerdict, result.receipt.errorCode], ["SKIP", "low_roi"]);
    assert.equal(result.receipt.roiScore, 1);
  });
  it("ALLOW/SKIP/BLOCK share one valid chain; tamper breaks it", async () => {
    const inner = countingInner();
    const payer = new BudgetedPayer(inner, BudgetLedger.fromUsd(0.25, 0.05, 0.01), { guard });
    const allow = await payer.execute(searchReq("k5"));
    const skip = await payer.execute({
      url: "https://agent402.tools/api/meta?url=https://example.com", method: "GET",
      idempotencyKey: "k6", context: { roiScore: 0 },
    });
    const block = await payer.execute({
      url: "https://agent402.tools/api/answer?q=x", method: "GET", idempotencyKey: "k7",
    });
    const chain = [allow.receipt, skip.receipt, block.receipt];
    assert.deepEqual(chain.map((r) => r.guardVerdict), ["ALLOW", "SKIP", "BLOCK"]);
    assert.equal(verifyReceiptChain(chain).ok, true);
    const tampered = chain.map((r) => ({ ...r }));
    tampered[1]!.guardVerdict = "ALLOW";
    assert.deepEqual(verifyReceiptChain(tampered), { ok: false, index: 1, reason: "hash_mismatch" });
    const tamperedRoi = chain.map((r) => ({ ...r }));
    tamperedRoi[1]!.roiScore = 9;
    assert.deepEqual(verifyReceiptChain(tamperedRoi), { ok: false, index: 1, reason: "hash_mismatch" });
    const removed = [chain[0]!, chain[2]!];
    assert.deepEqual(verifyReceiptChain(removed), { ok: false, index: 1, reason: "prev_hash_mismatch" });
  });
  it("old receipts without guard fields still verify", () => {
    const old: SpendReceipt = blankReceipt({
      tool: "search", url: "https://agent402.tools/api/search", method: "GET", outcome: "paid",
    });
    chainReceipt(old, GENESIS_PREV_HASH);
    assert.equal(verifyReceiptChain([old]).ok, true);
  });
  it("no guard configured: behaviour unchanged, no verdict stamped", async () => {
    const inner = countingInner();
    const payer = new BudgetedPayer(inner, BudgetLedger.fromUsd(0.25, 0.05, 0.01));
    const result = await payer.execute(searchReq("k8"));
    assert.equal(result.receipt.outcome, "paid");
    assert.equal(result.receipt.guardVerdict, undefined);
  });
});
