import { randomUUID } from "node:crypto";
import type { I18n } from "../i18n";
import type { ApprovalMode } from "../runtime/config";
import type { LoggerLike } from "../runtime/logger";
import type { ReviewIssue, RiskAnalysis } from "../types";
import type { ApprovalOutcome } from "./flow";
import { normalizeRecommend, normalizeRisk, type PolicyDecision } from "./policy";
import type { RuleReview } from "./semantic";
import type { ScopeExclusion } from "./semantic-scope";

// The random run tag separates concurrent sessions without exposing the host's
// session ID. Never record requests, rule identifiers or model payloads.
export interface ReviewEvent {
  seq: number;
  mode: ApprovalMode;
  exclusion?: ScopeExclusion | "critical" | "service";
  form?: "fixed" | "range" | "keywords" | "workflow" | "compound";
  selection?: "match" | "miss" | "compound" | "exceeded" | "storage-error";
  decision?: "allow" | "block" | "no-verdict";
  risk?: "low" | "medium" | "high" | "unknown";
  recommend?: "allow" | "deny" | "depends" | "unknown";
  issue?: ReviewIssue;
  prompt?: "mandatory" | "interactive" | "veto" | "no-verdict";
  save?: "created";
  personal?: "local" | "ssh" | "api" | "mixed";
  benchmark?: "first" | "repeat";
  result?: "personal" | "exact" | "reused" | "auto" | "manual" | "denied" | "blocked" | "aborted" | "target-changed" | "grant-revoked";
}

export function noteSelection(event: ReviewEvent, review: RuleReview): void {
  // A fixed grant can cover a call even when a workflow range is also available.
  const form = review.match?.forms?.[0] ?? review.workflowRange ?? review.form;
  event.form = form.workflow ? "workflow" : form.words ? "keywords" : form.limit ? "range"
    : review.operations?.length ? "compound" : "fixed";
  event.selection = review.storageError ? "storage-error" : review.match ? "match"
    : review.exceededLimit ? "exceeded" : review.operations?.length ? "compound" : "miss";
}

export function noteVerdict(event: ReviewEvent, analysis: RiskAnalysis | null, decision: PolicyDecision | null): void {
  event.decision = decision?.verdict ?? "no-verdict";
  event.risk = normalizeRisk(analysis?.risk) ?? "unknown";
  event.recommend = normalizeRecommend(analysis?.recommend) ?? "unknown";
}

class SessionDiagnostics {
  private readonly run = randomUUID();
  private sequence = 0;
  private readonly recent: ReviewEvent[] = [];
  private readonly counts = { reviewed: 0, matched: 0, reused: 0, exact: 0, created: 0, prompted: 0, personal: 0 };

  begin(mode: ApprovalMode): ReviewEvent {
    return { seq: ++this.sequence, mode };
  }

  finish(event: ReviewEvent, outcome: ApprovalOutcome, logger: LoggerLike): void {
    const { source, allowed } = outcome;
    if (!allowed) {
      event.result = source === "user" ? "denied" : source === "aborted" || source === "grant-revoked" ||
        source === "target-changed" ? source : "blocked";
    } else if (source === "personal") {
      event.result = "personal";
      this.counts.personal++;
    } else if (source === "allowlist") {
      event.result = event.result === "reused" ? "reused" : "exact";
      this.counts[event.result]++;
    } else event.result = source === "user" ? "manual" : "auto";
    this.counts.reviewed++;
    if (event.selection === "match") this.counts.matched++;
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
      `#${e.seq}`, e.mode, e.exclusion, e.form, e.selection && `scope=${e.selection}`,
      e.issue, e.risk, e.recommend, e.decision && `decision=${e.decision}`,
      e.personal && `profile=${e.personal}`, e.benchmark && `benchmark=${e.benchmark}`, e.prompt, e.result, e.save,
    ].filter(Boolean).join(" "));
    return [t.diagnosticsTitle, totals, ...rows].join("\n");
  }
}

// Tools and commands share the session lifetime signal, not a reusable host ID.
const sessions = new WeakMap<object, SessionDiagnostics>();
export function diagnosticsFor(owner: object): SessionDiagnostics {
  let diagnostics = sessions.get(owner);
  if (!diagnostics) {
    diagnostics = new SessionDiagnostics();
    sessions.set(owner, diagnostics);
  }
  return diagnostics;
}
