import { createHash, randomUUID } from "node:crypto";
import { formatAmount, microToUsd, parseUsd, usdToMicro } from "../money.js";
import type { SpendOutcome, SpendReceipt } from "../types.js";
import { resolveTool } from "../tools/catalog.js";
import type { KitePayer, PaidRequest, PaidResult } from "./types.js";
import { PayerError, SESSION_STOP_CODES } from "./types.js";
import { evaluateGuard, type GuardDecision } from "./guard.js";

export interface BudgetGuardConfig {
  dailyCapUsd: number;
  /** Charged today before this run (same mode), from the daily ledger. */
  dailySpentUsd: number;
  minRoiScore: number;
  roiGateEnabled: boolean;
  mode: "dry-run" | "live";
}

/**
 * Hard spend cap for Agent402 calls.
 * A call is refused when listPrice + slack is greater than remaining,
 * or when listPrice is above the per-transaction cap.
 * A settled or unknown failure still debits. A kpass error that arrives
 * before any payment or usage object does not.
 */
export class BudgetLedger {
  spentMicro = 0;
  stopped = false;
  stopReason?: string;

  constructor(
    public capMicro: number,
    readonly perTxMicro: number,
    readonly slackMicro: number,
  ) {}

  static fromUsd(capUsd: number, perTxUsd: number, slackUsd: number): BudgetLedger {
    return new BudgetLedger(usdToMicro(capUsd), usdToMicro(perTxUsd), usdToMicro(slackUsd));
  }

  remainingMicro(): number {
    return Math.max(0, this.capMicro - this.spentMicro);
  }

  remainingUsd(): number {
    return microToUsd(this.remainingMicro());
  }

  spentUsd(): number {
    return microToUsd(this.spentMicro);
  }

  capUsd(): number {
    return microToUsd(this.capMicro);
  }

  /**
   * Lower the cap to a planner limit. Never raises it and never drops it below spent.
   */
  tightenCapUsd(usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    const next = usdToMicro(usd);
    if (next >= this.capMicro) return;
    if (next < this.spentMicro) {
      this.capMicro = this.spentMicro;
      this.stopped = true;
      this.stopReason = "plan_cap";
      return;
    }
    this.capMicro = next;
  }

  wouldExceed(listPriceUsd: number): "ok" | "per_tx" | "budget" | "stopped" {
    if (this.stopped) return "stopped";
    const list = usdToMicro(listPriceUsd);
    if (list > this.perTxMicro) return "per_tx";
    if (list + this.slackMicro > this.remainingMicro()) return "budget";
    return "ok";
  }

  debit(micro: number): void {
    if (!Number.isFinite(micro) || micro < 0) throw new Error("Invalid debit");
    this.spentMicro += micro;
  }
}

/**
 * Stable ceiling for one run: the lower of the user budget and the session max.
 * Settled session spend reduces remaining, not this ceiling. Unpaid receipts
 * (prePayment, skipped_budget, planner_rejected) are not an input.
 */
export function runCapUsd(input: {
  userBudgetUsd: number;
  sessionMaxUsd: number;
  sessionSpentUsd?: number;
}): number {
  const spent = input.sessionSpentUsd ?? 0;
  const room = Math.max(0, input.sessionMaxUsd - spent);
  return Math.min(input.userBudgetUsd, room);
}

/** True when this receipt must not debit or reserve budget. */
export function isUnchargedReceipt(receipt: SpendReceipt): boolean {
  if (receipt.outcome === "skipped_budget" || receipt.outcome === "replayed") return true;
  if (receipt.prePayment) return true;
  if (receipt.errorCode === "planner_rejected" || receipt.errorCode === "session_not_found") return true;
  return false;
}

/**
 * Move the ledger by this receipt.
 * `usage.spent_total` is the session's absolute settled total, so it replaces
 * the local sum instead of being added again. Uncharged receipts do nothing.
 */
export function applyReceiptSpend(ledger: BudgetLedger, listPriceUsd: number, receipt: SpendReceipt): void {
  if (isUnchargedReceipt(receipt)) return;
  const absolute = parseUsd(receipt.spentTotal);
  if (absolute !== null) {
    const micro = usdToMicro(absolute);
    if (micro > ledger.spentMicro) ledger.spentMicro = micro;
    return;
  }
  ledger.debit(debitMicroForReceipt(listPriceUsd, receipt));
}

export function debitMicroForReceipt(listPriceUsd: number, receipt: SpendReceipt): number {
  if (isUnchargedReceipt(receipt)) return 0;
  if (receipt.outcome === "session_exhausted") {
    const paid = parseUsd(receipt.paidAmount);
    return paid === null ? 0 : usdToMicro(paid);
  }
  const paid = parseUsd(receipt.paidAmount);
  if (paid !== null) return usdToMicro(paid);
  // Timeouts and unparsable output have no envelope. Count the list price.
  return usdToMicro(listPriceUsd);
}

/** prevHash of the first receipt in a chain (no predecessor). */
export const GENESIS_PREV_HASH = "0".repeat(64);

/**
 * Canonical JSON of a receipt: all fields except `hash`, keys sorted.
 * The hash covers this content, so any later edit to any field breaks it.
 * `undefined` fields are dropped by JSON.stringify, so "absent" and
 * "undefined" canonicalize the same way.
 */
export function canonicalReceiptJson(receipt: SpendReceipt): string {
  const { hash: _ignored, ...rest } = receipt;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(rest).sort()) {
    sorted[key] = (rest as Record<string, unknown>)[key];
  }
  return JSON.stringify(sorted);
}

/** SHA-256 over the canonical receipt content (which includes prevHash). */
export function receiptHash(receipt: SpendReceipt): string {
  return createHash("sha256").update(canonicalReceiptJson(receipt), "utf8").digest("hex");
}

/** Link a receipt after `prevHash` and stamp its hash. Mutates the receipt. */
export function chainReceipt(receipt: SpendReceipt, prevHash: string): SpendReceipt {
  receipt.prevHash = prevHash;
  receipt.hash = receiptHash(receipt);
  return receipt;
}

export type ReceiptChainVerification =
  | { ok: true }
  | { ok: false; index: number; reason: "hash_mismatch" | "prev_hash_mismatch" };

/**
 * Recompute every hash and check every link. Fails at the first receipt
 * whose stored hash does not match its content, or whose prevHash does
 * not equal the previous receipt's hash (genesis for index 0).
 */
export function verifyReceiptChain(receipts: readonly SpendReceipt[]): ReceiptChainVerification {
  let prev = GENESIS_PREV_HASH;
  for (let i = 0; i < receipts.length; i++) {
    const receipt = receipts[i];
    if (receipt === undefined) {
      return { ok: false, index: i, reason: "prev_hash_mismatch" };
    }
    if (receipt.prevHash !== prev) {
      return { ok: false, index: i, reason: "prev_hash_mismatch" };
    }
    if (receipt.hash !== receiptHash(receipt)) {
      return { ok: false, index: i, reason: "hash_mismatch" };
    }
    prev = receipt.hash as string;
  }
  return { ok: true };
}

export function blankReceipt(partial: {
  tool: string;
  url: string;
  method: string;
  outcome: SpendOutcome;
  idempotencyKey?: string;
  listPriceUsd?: number;
  errorCode?: string;
  detail?: string;
  sessionId?: string;
  now?: Date;
}): SpendReceipt {
  return {
    id: `rct_${randomUUID()}`,
    ts: (partial.now ?? new Date()).toISOString(),
    tool: partial.tool,
    url: partial.url,
    method: partial.method,
    idempotencyKey: partial.idempotencyKey ?? randomUUID(),
    listPriceUsd: partial.listPriceUsd,
    sessionId: partial.sessionId,
    outcome: partial.outcome,
    errorCode: partial.errorCode,
    detail: partial.detail,
    merchantStatus: 0,
  };
}

function stamp(receipt: SpendReceipt, ledger: BudgetLedger): SpendReceipt {
  receipt.spentTotal = formatAmount(ledger.spentMicro);
  receipt.maxTotal = formatAmount(ledger.capMicro);
  return receipt;
}

/**
 * Wraps any payer and refuses a call before it is sent when the estimate
 * would break the remaining cap. Thrown payer errors debit the list price
 * (the call was attempted) unless the error opts out.
 */
export class BudgetedPayer implements KitePayer {
  /** Hash of the last receipt this payer chained; genesis before the first. */
  private lastHash = GENESIS_PREV_HASH;
  private dailySpentMicro: number | undefined;

  private guardDecision(toolId: string, listPriceUsd: number, roiScore?: number): GuardDecision | undefined {
    const guard = this.opts.guard;
    if (!guard) return undefined;
    this.dailySpentMicro ??= usdToMicro(guard.dailySpentUsd);
    return evaluateGuard(
      {
        runCapUsd: this.ledger.capUsd(),
        perTxCapUsd: microToUsd(this.ledger.perTxMicro),
        slackUsd: microToUsd(this.ledger.slackMicro),
        dailyCapUsd: guard.dailyCapUsd,
        dailySpentUsd: microToUsd(this.dailySpentMicro),
        minRoiScore: guard.minRoiScore,
        roiGateEnabled: guard.roiGateEnabled,
      },
      {
        tool: toolId,
        listPriceUsd,
        runSpentUsd: this.ledger.spentUsd(),
        stopped: this.ledger.stopped,
        roiScore,
        mode: guard.mode,
      },
    );
  }

  private stampGuard(receipt: SpendReceipt, decision: GuardDecision, chargedMicro = 0): void {
    receipt.guardVerdict = decision.verdict;
    receipt.guardReason = decision.reason;
    if (decision.roiScore !== undefined) receipt.roiScore = decision.roiScore;
    receipt.mode = decision.mode;
    this.dailySpentMicro = (this.dailySpentMicro ?? 0) + chargedMicro;
    receipt.dailySpentTotal = formatAmount(this.dailySpentMicro);
  }

  constructor(
    private readonly inner: KitePayer,
    readonly ledger: BudgetLedger,
    private readonly opts: {
      sessionId?: string;
      now?: () => Date;
      /**
       * Console graph id to stamp on every receipt (e.g. the main graph).
       * Unset until the caller wires the real console graph.
       */
      graphId?: string;
      /**
       * Graph node for a receipt: a fixed node id, or a mapper from the
       * receipt's tool id to its node in the console graph. Unset until
       * the caller wires the real console node names.
       */
      graphNode?: string | ((tool: string) => string | undefined);
      /** Budget Guard & ROI Gate. Unset = pre-guard behaviour, unchanged. */
      guard?: BudgetGuardConfig;
    } = {},
  ) {}

  async remainingBudgetUsd(): Promise<number> {
    return this.ledger.remainingUsd();
  }

  /**
   * Stamp the graph context and link this receipt into the hash chain.
   * Call after every other receipt mutation, so the hash covers the
   * final receipt content. Advances the chain to this receipt's hash.
   */
  linkReceipt(receipt: SpendReceipt): SpendReceipt {
    if (this.opts.graphId !== undefined) receipt.graphId = this.opts.graphId;
    const node =
      typeof this.opts.graphNode === "function"
        ? this.opts.graphNode(receipt.tool)
        : this.opts.graphNode;
    if (node !== undefined) receipt.graphNode = node;
    receipt.prevHash = this.lastHash;
    receipt.hash = receiptHash(receipt);
    this.lastHash = receipt.hash;
    return receipt;
  }

  /**
   * Stamp ledger totals, then link the receipt into the hash chain.
   * Runs last, after every other receipt mutation, so the hash covers
   * the final receipt content.
   */
  private finish(receipt: SpendReceipt): SpendReceipt {
    stamp(receipt, this.ledger);
    return this.linkReceipt(receipt);
  }

  async execute(req: PaidRequest): Promise<PaidResult> {
    const tool = resolveTool(req.url);
    const now = this.opts.now ?? (() => new Date());
    if (!tool) {
      const unknown = blankReceipt({
          tool: "unknown",
          url: req.url,
          method: req.method,
          outcome: "skipped_budget",
          idempotencyKey: req.idempotencyKey,
          errorCode: "tool_not_allowlisted",
          detail: "URL is not an allowlisted Agent402 tool.",
          sessionId: req.sessionId ?? this.opts.sessionId,
          now: now(),
        });
      if (this.opts.guard) {
        this.stampGuard(unknown, {
          verdict: "BLOCK", reason: "tool_not_allowlisted",
          detail: unknown.detail ?? "", listPriceUsd: 0,
          runRemainingUsd: this.ledger.remainingUsd(), dailyRemainingUsd: 0,
          mode: this.opts.guard.mode,
        });
      }
      const receipt = this.finish(unknown);
      return { ok: false, merchantStatus: 0, body: null, receipt, raw: null };
    }

    const decision = this.guardDecision(tool.id, tool.listPriceUsd, req.context?.roiScore);
    if (decision && decision.verdict !== "ALLOW") {
      const refused = blankReceipt({
        tool: tool.id,
        url: req.url,
        method: req.method,
        outcome: "skipped_budget",
        idempotencyKey: req.idempotencyKey,
        listPriceUsd: tool.listPriceUsd,
        errorCode: decision.reason,
        detail: decision.detail,
        sessionId: req.sessionId ?? this.opts.sessionId,
        now: now(),
      });
      this.stampGuard(refused, decision);
      return { ok: false, merchantStatus: 0, body: null, receipt: this.finish(refused), raw: null };
    }

    const gate = this.ledger.wouldExceed(tool.listPriceUsd);
    if (gate !== "ok") {
      const errorCode =
        gate === "per_tx" ? "exceeds_per_tx_cap" : gate === "stopped" ? "session_stopped" : "over_budget";
      const detail =
        gate === "per_tx"
          ? `List price ${tool.listPriceUsd} is above the per-transaction cap.`
          : gate === "stopped"
            ? `Not sent. Spending is stopped (${this.ledger.stopReason ?? "budget"}).`
            : `Not sent. List price ${tool.listPriceUsd} plus slack would exceed the remaining cap.`;
      const receipt = this.finish(
        blankReceipt({
          tool: tool.id,
          url: req.url,
          method: req.method,
          outcome: "skipped_budget",
          idempotencyKey: req.idempotencyKey,
          listPriceUsd: tool.listPriceUsd,
          errorCode,
          detail,
          sessionId: req.sessionId ?? this.opts.sessionId,
          now: now(),
        }),
      );
      return { ok: false, merchantStatus: 0, body: null, receipt, raw: null };
    }

    try {
      const result = await this.inner.execute(req);
      applyReceiptSpend(this.ledger, tool.listPriceUsd, result.receipt);
      result.receipt.tool = tool.id;
      result.receipt.listPriceUsd ??= tool.listPriceUsd;
      result.receipt.sessionId ??= req.sessionId ?? this.opts.sessionId;
      if (
        result.receipt.outcome === "session_exhausted" ||
        (result.receipt.errorCode && SESSION_STOP_CODES.has(result.receipt.errorCode))
      ) {
        this.ledger.stopped = true;
        this.ledger.stopReason = result.receipt.errorCode ?? "session_exhausted";
        if (result.receipt.outcome === "paid" || result.receipt.outcome === "replayed") {
          result.receipt.outcome = "session_exhausted";
        }
      }
      if (decision) {
        this.stampGuard(result.receipt, decision, debitMicroForReceipt(tool.listPriceUsd, result.receipt));
      }
      this.finish(result.receipt);
      return result;
    } catch (err) {
      if (err instanceof PayerError && !err.debit) throw err;
      this.ledger.debit(usdToMicro(tool.listPriceUsd));
      const receipt = blankReceipt({
        tool: tool.id,
        url: req.url,
        method: req.method,
        outcome: "failed",
        idempotencyKey: req.idempotencyKey,
        listPriceUsd: tool.listPriceUsd,
        errorCode: "payer_error",
        detail: err instanceof Error ? err.message : "Payer failed before a receipt.",
        sessionId: req.sessionId ?? this.opts.sessionId,
        now: now(),
      });
      // Set before finish(): the hash must cover the paid amount.
      receipt.paidAmount = formatAmount(usdToMicro(tool.listPriceUsd));
      if (decision) this.stampGuard(receipt, decision, usdToMicro(tool.listPriceUsd));
      return { ok: false, merchantStatus: 0, body: null, receipt: this.finish(receipt), raw: null };
    }
  }
}
