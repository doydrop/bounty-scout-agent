import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { microToUsd } from "../money.js";
import type { SpendReceipt } from "../types.js";
import { debitMicroForReceipt, isUnchargedReceipt } from "./budget.js";

/**
 * Daily spend from data/receipts.jsonl: only receipts that were actually
 * charged (isUnchargedReceipt), on the same UTC day, in the same mode —
 * dry-run spend must never eat the live daily cap. Missing file = 0;
 * broken lines are skipped with a warning.
 */
export function readDailySpendUsd(
  dataDir: string,
  now: Date,
  mode: "dry-run" | "live",
  warn: (message: string) => void = (message) => console.error(message),
): number {
  const file = path.join(dataDir, "receipts.jsonl");
  if (!existsSync(file)) return 0;
  const day = now.toISOString().slice(0, 10);
  let micro = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let receipt: SpendReceipt;
    try {
      receipt = JSON.parse(line) as SpendReceipt;
    } catch {
      warn(`daily-ledger: skipping broken receipts.jsonl line`);
      continue;
    }
    if (receipt.mode !== mode) continue;
    if (typeof receipt.ts !== "string" || receipt.ts.slice(0, 10) !== day) continue;
    if (isUnchargedReceipt(receipt)) continue;
    micro += debitMicroForReceipt(receipt.listPriceUsd ?? 0, receipt);
  }
  return microToUsd(micro);
}
