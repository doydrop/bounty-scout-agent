import { microToUsd, usdToMicro } from "../money.js";
import type { ScoutCriteria } from "../types.js";

/**
 * Kite Passport x402 Budget Guard & ROI Gate (pure, no I/O).
 *
 * Every paid Agent402 call (SERV graph nodes paid_search, paid_enrich,
 * conditional_enrichment) passes through evaluateGuard() before the x402
 * payment runs. The verdict — ALLOW, SKIP or BLOCK — is stamped on the
 * hash-chained spend receipt, including calls that never spend.
 *
 * The ROI gate is a HEURISTIC, not the SERV scout_score: scout_score runs
 * AFTER enrichment, so the gate can only use what search already returned
 * (title/snippet/meta/publishedAt). preEnrichmentRoi() scores that 0-10.
 */

export type GuardVerdict = "ALLOW" | "SKIP" | "BLOCK";

export type GuardReason =
  | "ok"
  | "exceeds_per_tx_cap"
  | "over_run_cap"
  | "over_daily_cap"
  | "session_stopped"
  | "low_roi"
  | "tool_not_allowlisted";

export interface GuardPolicy {
  runCapUsd: number;
  perTxCapUsd: number;
  slackUsd: number;
  dailyCapUsd: number;
  dailySpentUsd: number;
  minRoiScore: number;
  roiGateEnabled: boolean;
}

export interface GuardInput {
  /** Tool id (search, meta, extract, ...) or graph node id. */
  tool: string;
  listPriceUsd: number;
  runSpentUsd: number;
  stopped?: boolean;
  /** Pre-enrichment heuristic score; enrichment nodes only. */
  roiScore?: number;
  mode: "dry-run" | "live";
}

export interface GuardDecision {
  verdict: GuardVerdict;
  reason: GuardReason;
  detail: string;
  listPriceUsd: number;
  runRemainingUsd: number;
  dailyRemainingUsd: number;
  roiScore?: number;
  mode: "dry-run" | "live";
}

/** Tools behind the paid_enrich / conditional_enrichment graph nodes. */
export const ENRICHMENT_TOOLS = new Set(["meta", "extract", "pdf", "render", "paid_enrich", "conditional_enrichment"]);

export function evaluateGuard(policy: GuardPolicy, input: GuardInput): GuardDecision {
  const listMicro = usdToMicro(input.listPriceUsd);
  const slackMicro = usdToMicro(policy.slackUsd);
  const runRemainingMicro = Math.max(0, usdToMicro(policy.runCapUsd) - usdToMicro(input.runSpentUsd));
  const dailyRemainingMicro = Math.max(0, usdToMicro(policy.dailyCapUsd) - usdToMicro(policy.dailySpentUsd));
  const base = {
    listPriceUsd: input.listPriceUsd,
    runRemainingUsd: microToUsd(runRemainingMicro),
    dailyRemainingUsd: microToUsd(dailyRemainingMicro),
    roiScore: input.roiScore,
    mode: input.mode,
  };
  if (input.stopped) {
    return { ...base, verdict: "BLOCK", reason: "session_stopped", detail: "Not sent. Spending is stopped for this session." };
  }
  if (listMicro > usdToMicro(policy.perTxCapUsd)) {
    return { ...base, verdict: "BLOCK", reason: "exceeds_per_tx_cap", detail: `List price ${input.listPriceUsd} is above the per-transaction cap ${policy.perTxCapUsd}.` };
  }
  if (listMicro + slackMicro > runRemainingMicro) {
    return { ...base, verdict: "BLOCK", reason: "over_run_cap", detail: `List price ${input.listPriceUsd} plus slack would exceed the remaining run cap.` };
  }
  if (usdToMicro(policy.dailySpentUsd) + listMicro + slackMicro > usdToMicro(policy.dailyCapUsd)) {
    return { ...base, verdict: "BLOCK", reason: "over_daily_cap", detail: `List price ${input.listPriceUsd} plus slack would exceed the daily cap ${policy.dailyCapUsd}.` };
  }
  if (
    ENRICHMENT_TOOLS.has(input.tool) &&
    policy.roiGateEnabled &&
    input.roiScore !== undefined &&
    input.roiScore < policy.minRoiScore
  ) {
    return { ...base, verdict: "SKIP", reason: "low_roi", detail: `ROI heuristic score ${input.roiScore} is under the minimum ${policy.minRoiScore}; enrichment skipped.` };
  }
  return { ...base, verdict: "ALLOW", reason: "ok", detail: "Within per-tx, run and daily caps." };
}

export interface RoiCandidate {
  title: string;
  snippet?: string;
  metaDescription?: string;
  publishedAt?: string;
}

const POSITIVE = ["bounty", "contest", "grant", "hackathon", "prize", "reward", "competition"];
const SCAM = ["send sol", "send eth", "claim", "connect wallet", "entry fee", "double your", "airdrop claim"];

/**
 * Deterministic 0-10 heuristic from search-result text only.
 * This is NOT the SERV scout_score (that runs after enrichment); it only
 * decides whether enrichment is worth paying for at all.
 */
export function preEnrichmentRoi(
  candidate: RoiCandidate,
  criteria: Pick<ScoutCriteria, "chains">,
  now: Date = new Date(),
): number {
  const text = `${candidate.title} ${candidate.snippet ?? ""} ${candidate.metaDescription ?? ""}`.toLowerCase();
  let score = 2;
  for (const word of POSITIVE) {
    if (text.includes(word)) score += 1.5;
  }
  if (/\$\s?\d[\d,.]*\s?(k|m|usd|usdc)?\b/.test(text) || /\d[\d,.]*\s?(usd|usdc|sol)\b/.test(text)) {
    score += 2; // a stated reward amount
  }
  for (const chain of criteria.chains) {
    if (chain && text.includes(chain.toLowerCase())) score += 1.5;
  }
  if (candidate.publishedAt) {
    const published = Date.parse(candidate.publishedAt);
    if (Number.isFinite(published)) {
      const ageDays = (now.getTime() - published) / 86_400_000;
      if (ageDays <= 30) score += 1;
      else if (ageDays > 365) score -= 1;
    }
  }
  for (const signal of SCAM) {
    if (text.includes(signal)) score -= 3;
  }
  return Math.max(0, Math.min(10, Math.round(score * 10) / 10));
}
