import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { readDailySpendUsd } from "../src/kite/daily-ledger.js";
import { evaluateGuard, preEnrichmentRoi, type GuardPolicy } from "../src/kite/guard.js";
import type { SpendReceipt } from "../src/types.js";

const policy: GuardPolicy = {
  runCapUsd: 0.25, perTxCapUsd: 0.05, slackUsd: 0.01,
  dailyCapUsd: 1, dailySpentUsd: 0, minRoiScore: 3, roiGateEnabled: true,
};
const input = { tool: "search", listPriceUsd: 0.01, runSpentUsd: 0, mode: "dry-run" as const };

describe("evaluateGuard", () => {
  it("allows a call inside every cap", () => {
    const d = evaluateGuard(policy, input);
    assert.equal(d.verdict, "ALLOW");
    assert.equal(d.reason, "ok");
  });
  it("blocks when stopped, before any cap check", () => {
    const d = evaluateGuard(policy, { ...input, stopped: true, listPriceUsd: 99 });
    assert.deepEqual([d.verdict, d.reason], ["BLOCK", "session_stopped"]);
  });
  it("blocks over the per-tx cap", () => {
    const d = evaluateGuard(policy, { ...input, listPriceUsd: 0.08 });
    assert.deepEqual([d.verdict, d.reason], ["BLOCK", "exceeds_per_tx_cap"]);
  });
  it("blocks over the run cap including slack, sub-cent precise", () => {
    const d = evaluateGuard(policy, { ...input, tool: "meta", listPriceUsd: 0.002, runSpentUsd: 0.24 });
    assert.deepEqual([d.verdict, d.reason], ["BLOCK", "over_run_cap"]);
  });
  it("blocks over the daily cap while the run cap is fine", () => {
    const d = evaluateGuard({ ...policy, dailySpentUsd: 0.995 }, input);
    assert.deepEqual([d.verdict, d.reason], ["BLOCK", "over_daily_cap"]);
  });
  it("skips low-ROI enrichment, never search", () => {
    const enrich = evaluateGuard(policy, { ...input, tool: "extract", roiScore: 1 });
    assert.deepEqual([enrich.verdict, enrich.reason], ["SKIP", "low_roi"]);
    const search = evaluateGuard(policy, { ...input, tool: "search", roiScore: 0 });
    assert.equal(search.verdict, "ALLOW");
  });
  it("allows ROI exactly at threshold and when the gate is off", () => {
    assert.equal(evaluateGuard(policy, { ...input, tool: "meta", roiScore: 3 }).verdict, "ALLOW");
    assert.equal(
      evaluateGuard({ ...policy, roiGateEnabled: false }, { ...input, tool: "meta", roiScore: 0 }).verdict,
      "ALLOW",
    );
  });
});

describe("preEnrichmentRoi", () => {
  it("scores a real bounty above a scam claim", () => {
    const good = preEnrichmentRoi(
      { title: "Solana hackathon bounty", snippet: "Win $5,000 USDC in the contest", publishedAt: new Date().toISOString() },
      { chains: ["solana"] },
    );
    const scam = preEnrichmentRoi(
      { title: "Claim 50 SOL bounty", snippet: "Connect wallet and send SOL to claim" },
      { chains: ["solana"] },
    );
    assert.ok(good >= 3, `good=${good}`);
    assert.ok(scam < 3, `scam=${scam}`);
    assert.ok(good > scam);
  });
});

describe("readDailySpendUsd", () => {
  const receipt = (partial: Partial<SpendReceipt>): SpendReceipt => ({
    id: "rct_x", ts: "2026-12-21T10:00:00.000Z", tool: "search", url: "https://agent402.tools/api/search",
    method: "GET", idempotencyKey: "k", outcome: "paid", paidAmount: "0.01", mode: "live", ...partial,
  });
  it("sums only same UTC day, same mode, charged receipts", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "daily-"));
    const lines = [
      receipt({}),
      receipt({ paidAmount: "0.02" }),
      receipt({ mode: "dry-run", paidAmount: "0.50" }),
      receipt({ ts: "2026-12-20T23:59:59.000Z", paidAmount: "0.50" }),
      receipt({ outcome: "skipped_budget", paidAmount: undefined, listPriceUsd: 0.01 }),
      receipt({ prePayment: true, outcome: "failed", paidAmount: "0.50" }),
    ].map((r) => JSON.stringify(r));
    lines.push("{broken json");
    writeFileSync(path.join(dir, "receipts.jsonl"), lines.join("\n") + "\n");
    const warnings: string[] = [];
    const total = readDailySpendUsd(dir, new Date("2026-12-21T12:00:00Z"), "live", (m) => warnings.push(m));
    assert.equal(total, 0.03);
    assert.equal(warnings.length, 1);
    assert.equal(readDailySpendUsd(dir, new Date("2026-12-21T12:00:00Z"), "dry-run", () => {}), 0.5);
  });
  it("missing file is zero", () => {
    assert.equal(readDailySpendUsd("/nonexistent-dir-xyz", new Date(), "live"), 0);
  });
});
