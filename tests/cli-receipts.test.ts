import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { blankReceipt, chainReceipt, GENESIS_PREV_HASH } from "../src/kite/budget.js";
import type { RunRecord } from "../src/types.js";

function runVerify(dataDir: string) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "receipts", "verify"],
    {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { ...process.env, SCOUT_MODE: "dry-run", SCOUT_DATA_DIR: dataDir },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
}

function writeRun(dataDir: string, tamper: boolean) {
  mkdirSync(dataDir, { recursive: true });
  const receipt = blankReceipt({
    tool: "search", url: "https://agent402.tools/api/search", method: "GET", outcome: "paid",
  });
  receipt.guardVerdict = "ALLOW";
  receipt.guardReason = "ok";
  chainReceipt(receipt, GENESIS_PREV_HASH);
  if (tamper) receipt.guardVerdict = "BLOCK";
  const record = { digest: {}, receipts: [receipt] } as unknown as RunRecord;
  writeFileSync(path.join(dataDir, "last-run.json"), JSON.stringify(record, null, 2));
}

describe("bounty-scout receipts verify", () => {
  it("exit 0 for a clean chain, 1 for a tampered one", () => {
    const clean = mkdtempSync(path.join(tmpdir(), "receipts-clean-"));
    writeRun(clean, false);
    const ok = runVerify(clean);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /OK: 1 receipts/);
    const dirty = mkdtempSync(path.join(tmpdir(), "receipts-dirty-"));
    writeRun(dirty, true);
    const bad = runVerify(dirty);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /FAIL: receipt 0 \(hash_mismatch\)/);
  });
});
