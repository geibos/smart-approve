import type { ExtensionCtx, ReviewReporter, RiskAnalysis, SemanticReview } from "../types";
import type { I18n } from "../i18n";
import type { LoggerLike } from "../runtime/logger";
import { currentModel } from "./current-model";
import { withDeadline } from "./deadline";
import { completeChat, reportIssue, type OmpChatLoader } from "./chat";
import { NativeDecisionProtocol, type NativeDecisionInput } from "./native-decision-protocol";
import { OmpNativeJudgeDecisionAdapter, type OmpNativeJudgmentSupportLoader } from "./omp-native-judge-adapter";
import { PiClassifierDecisionAdapter } from "./pi-classifier-adapter";

/** Omit for ordinary reviews that may need a human-readable explanation. */
export type ChatReview = "compact" | SemanticReview;

export const CURRENT_MODEL_SELECTOR = "@current";

/** Check host capabilities without loading credentials or resolving a model. */
export function unsupportedRole(ctx: ExtensionCtx, selector: string): boolean {
  return selector.startsWith("@") && selector !== CURRENT_MODEL_SELECTOR &&
    !selector.includes("/") && !ctx.models?.resolve;
}

/** A single budget covers authentication, provider setup, inference and validation. */
export class ModelInvoker {
  private readonly pi: PiClassifierDecisionAdapter;
  private readonly omp: OmpNativeJudgeDecisionAdapter;

  constructor(
    private readonly logger: LoggerLike,
    private readonly timeoutMs: number,
    judgeLoader?: OmpNativeJudgmentSupportLoader,
    private readonly chatLoader?: OmpChatLoader,
  ) {
    const protocol = new NativeDecisionProtocol();
    this.pi = new PiClassifierDecisionAdapter(protocol, timeoutMs, logger);
    this.omp = new OmpNativeJudgeDecisionAdapter(protocol, timeoutMs, logger, judgeLoader);
  }

  canAnalyze(ctx: ExtensionCtx, selector: string): boolean {
    return !!ctx.modelRegistry && !unsupportedRole(ctx, selector);
  }

  async analyze(
    subject: string,
    subjectLabel: string,
    behaviorLabels: string[],
    contextSection: string,
    t: I18n,
    model: string,
    signal?: AbortSignal,
    ctx?: ExtensionCtx,
    chatReview?: ChatReview,
    report?: ReviewReporter,
  ): Promise<RiskAnalysis | null> {
    if (signal?.aborted) return null;
    const registry = ctx?.modelRegistry;
    if (!registry || !ctx) return reportIssue(report, "unavailable");
    const input = { subject, subjectLabel, behaviorLabels, contextSection };
    try {
      return await withDeadline(this.timeoutMs, signal, async (requestSignal) => {
        const pinned = model === CURRENT_MODEL_SELECTOR;
        const live = pinned ? (ctx.models?.current ? ctx.models.current() : ctx.model) : undefined;
        const identity = currentModel(live);
        if (pinned && (!identity || String(live?.api) === "pi-virtual")) {
          return requestSignal.aborted ? null : reportIssue(report, "unavailable");
        }
        const spec = identity?.key ?? model;
        const pi = await this.pi.tryAnalyze(registry, spec, input, t, requestSignal, pinned);
        if (requestSignal.aborted) return null;
        const native = pi.matched ? pi : await this.omp.tryAnalyze(registry, spec, input, t, requestSignal, live);
        if (requestSignal.aborted) return null;
        if (native.matched) return native.analysis ?? reportIssue(report, "native-no-verdict");
        const compact = chatReview === "compact";
        const semantic = compact ? undefined : chatReview;
        const prompt = chatPrompt(input, t, compact, semantic);
        return completeChat(ctx, spec, live, prompt, requestSignal, this.chatLoader, semantic, report);
      }, () => reportIssue(report, "timeout"));
    } catch {
      if (signal?.aborted) return null;
      this.logger.log("Model review failed. No provider fallback was attempted.");
      return reportIssue(report, "provider-error");
    }
  }
}

/** Keep all user-controlled evidence inside one JSON value, separate from the verdict format. */
function chatPrompt(input: NativeDecisionInput, t: I18n, compact: boolean, semantic?: SemanticReview): string {
  const lines = [
    semantic ? `${t.promptIntro} ${t.promptSemantic}` : t.promptIntro,
    JSON.stringify(semantic ? { ...input, scope: semantic.scope, operations: semantic.operations } : input),
    t.promptOutput,
    '- risk: "low" | "medium" | "high"',
    `- recommend: ${t.promptRecommendDesc}`,
  ];
  if (!compact) lines.push(`- summary: ${t.promptSummaryDesc}`, `- detail: ${t.promptDetailDesc}`);
  if (semantic) {
    if (semantic.suggestWords) lines.push(`- suggestedWords: ${t.promptWords}`);
    lines.push(`- proposedRule: ${t.promptProposedRuleDesc}`, `- activity: ${t.promptActivityDesc}`);
  }
  lines.push(t.promptOnlyJson);
  return lines.join("\n");
}
