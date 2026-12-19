import { randomUUID } from "node:crypto";
import type { I18n } from "../i18n";
import type { ApprovalMode } from "../runtime/config";
import type { LoggerLike } from "../runtime/logger";
import type { ReviewIssue, RiskAnalysis } from "../types";
import type { ApprovalOutcome } from "./flow";
import { normalizeRecommend, normalizeRisk, type PolicyDecision } from "./policy";
import type { Coverage, RuleReview } from "./semantic";
import type { ShapeDiagnostic } from "./semantic-scope";

// Keep only bounded categories, counters and one-based positions. In particular,
// never retain the request, model payload, rule text, host paths or session ID.
export interface ReviewEvent extends Partial<ShapeDiagnostic> {
  seq: number;
  mode: ApprovalMode;
  eligibility?: "critical" | "no-ui" | "memory-off" | "unstable-target" | "no-session" | "no-selector" |
    "service" | "unsupported" | "analysis-off" | "eligible";
  available?: number;
  compatible?: number;
  candidates?: number;
  reviewer?: "chat" | "native" | "unavailable";
  sent?: number;
  durable?: "loaded" | "session-only" | "no-root" | "outside-project" | "storage-error";
  omitted?: boolean;
  workflow?: boolean;
  gaps?: number[];
  selection?: "storage-error" | "selected" | "budget" | "empty" | "context" | "scope";
  decision?: "allow" | "block" | "no-verdict";
  risk?: "low" | "medium" | "high" | "unknown";
  recommend?: "allow" | "deny" | "depends" | "unknown";
  issue?: ReviewIssue;
  coverage?: Coverage["reason"];
  missing?: number[];
  matched?: number;
  effects?: boolean;
  prompt?: "mandatory" | "interactive" | "veto" | "no-verdict" | "mismatch" | "storage-error" | "mode-change";
  save?: "created" | "duplicate";
  result?: "exact" | "reused" | "auto" | "manual" | "denied" | "blocked" | "aborted" | "target-changed" | "grant-revoked";
}

export function noteSelection(event: ReviewEvent, review: RuleReview): void {
  const { available, compatible, candidates, operationScopes, prefixSteps, operations } = review;
  event.available = available;
  event.compatible = compatible;
  event.candidates = candidates.length;
  event.omitted = !!review.rulesOmitted;
  event.selection = review.storageError ? "storage-error" : candidates.length ? "selected" :
    review.rulesOmitted ? "budget" : !available ? "empty" : !compatible ? "context" : "scope";
  const legacy = prefixSteps ? operations?.[0] : undefined;
  event.workflow = candidates.some(({ rule }) => rule.scope === review.scope || rule.scope === legacy);
  if (operationScopes) {
    const gaps: number[] = [];
    for (const [i, scope] of operationScopes.entries()) {
      if (!candidates.some(candidate => candidate.rule.scope === scope)) gaps.push(i + 1);
    }
    event.gaps = gaps;
  }
}

export function noteVerdict(event: ReviewEvent, analysis: RiskAnalysis | null, decision: PolicyDecision | null): void {
  event.decision = decision?.verdict ?? "no-verdict";
  event.risk = normalizeRisk(analysis?.risk) ?? "unknown";
  event.recommend = normalizeRecommend(analysis?.recommend) ??
    (analysis?.recommend?.trim().toLowerCase() === "depends" ? "depends" : "unknown");
  event.effects = analysis?.combinedEffectsCovered;
}

class SessionDiagnostics {
  private readonly run = randomUUID();
  private sequence = 0;
  private readonly recent: ReviewEvent[] = [];
  private readonly counts = { reviewed: 0, candidates: 0, reused: 0, exact: 0, created: 0, duplicate: 0, prompted: 0 };

  begin(mode: ApprovalMode, shape?: ShapeDiagnostic): ReviewEvent {
    return { seq: ++this.sequence, mode, ...shape };
  }

  finish(event: ReviewEvent, outcome: ApprovalOutcome, logger: LoggerLike): void {
    const { source, allowed } = outcome;
    if (!allowed) {
      event.result = source === "user" ? "denied" : source === "aborted" || source === "grant-revoked" ||
        source === "target-changed" ? source : "blocked";
    } else if (source === "allowlist") {
      event.result = event.result === "reused" ? "reused" : "exact";
      this.counts[event.result]++;
    } else event.result = source === "user" ? "manual" : "auto";
    this.counts.reviewed++;
    if (event.candidates) this.counts.candidates++;
    if (event.save) this.counts[event.save]++;
    if (event.prompt) this.counts.prompted++;
    if (this.recent.length === 5) this.recent.shift();
    this.recent.push(event);
    logger.log(`bash: review ${JSON.stringify({ run: this.run, ...event })}`);
  }

  summary(t: I18n): string {
    if (!this.recent.length) return t.diagnosticsEmpty;
    const totals = Object.entries(this.counts).map(([key, value]) => `${key}=${value}`).join(" ");
    const rows = this.recent.map(e => [
      `#${e.seq}`, e.form, e.exclusion ?? (e.eligibility !== "eligible" ? e.eligibility : undefined),
      e.durable !== "loaded" && e.durable, e.selection && `${e.selection}:${e.candidates}`,
      e.reviewer, e.issue, e.risk, e.recommend, e.decision && `decision=${e.decision}`, e.coverage,
      e.gaps?.length && `gaps=${e.gaps.join(",")}`, e.missing?.length && `missing=${e.missing.join(",")}`,
      e.prompt, e.result, e.save,
    ].filter(Boolean).join(" "));
    return [t.diagnosticsTitle, totals, ...rows].join("\n");
  }
}

// The same lifetime signal is shared across tools, dialog contexts and commands.
const sessions = new WeakMap<object, SessionDiagnostics>();
export function diagnosticsFor(owner: object): SessionDiagnostics {
  let diagnostics = sessions.get(owner);
  if (!diagnostics) {
    diagnostics = new SessionDiagnostics();
    sessions.set(owner, diagnostics);
  }
  return diagnostics;
}
