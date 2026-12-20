/**
 * Smart Approve — shared approval decision flow.
 *
 * One flow for every covered entry point (Bash, Eval, protected-path file
 * tools, and proc stdin routed through a gate):
 *
 *   exact grants -> UI requirements -> confirmed scopes -> model advice
 *   -> auto verdict by threshold, or interactive dialog -> remember.
 *
 * The flow never treats "statically undeterminable" as a decision by itself:
 * dynamic paths, MCP dispatch, and protected files all reach the model (or
 * the user) instead of being auto-approved by a regex fallback.
 */

import type { ManagedRule } from "./rule-types";
import type { CommandEvidence, ScopeExclusion } from "./semantic-scope";
import { describeForms } from "./command-form";
import { DIALOG, inReviewTurn } from "./queue";
import type { AllowList, GrantSubject } from "./allowlist";
import { unchangedWrites, type WriteTarget } from "../analysis/write-scope";
import type { AgentToolResult, ExtensionCtx, ReviewReporter, RiskAnalysis, SessionContext } from "../types";
import { benchmarkReview } from "./benchmark";
import { diagnosticsFor, noteSelection, noteVerdict, type ReviewEvent } from "./diagnostics";
import { diagnosticAdvice, type PersonalReview } from "./personal";
import type { ChatReview } from "../models/reviewer";
import { projectRoot, type RuleReview, type SemanticRules } from "./semantic";
import { reviewSuggestion } from "../runtime/rule-command";
import { reviewSignal, sessionIdOf, watchReviewHistory, type SessionLifetimes } from "../runtime/session";
import type { SmartApproveConfig } from "../runtime/config";
import { reviewPlan, usesModel, type AutoDecisionPolicy, type NoUIReason, type PolicyDecision } from "./policy";
import type { LoggerLike } from "../runtime/logger";
import type { I18n, Lang } from "../i18n";
import { confirmWithRemember, formatReviewBody } from "./dialog";

/** Narrow collaborator contracts (dependency inversion): concrete classes
 *  satisfy these structurally; tests can supply stubs. */
export type AllowListLike = Pick<AllowList, "unapproved" | "rememberSession" | "rememberPermanent">;

export interface ContextGathererLike {
  gather(ctx: ExtensionCtx, maxChars: number): SessionContext | null;
  format(sessionCtx: SessionContext | null, t: I18n): string;
}

export interface ModelInvokerLike {
  canAnalyze?(ctx: ExtensionCtx, selector: string): boolean;
  analyze(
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
  ): Promise<RiskAnalysis | null>;
}

export interface ApprovalDeps {
  rules?: SemanticRules;
  lifetimes?: SessionLifetimes;
  reviewSettingsSignal?: () => AbortSignal;
  config: SmartApproveConfig;
  allowList: AllowListLike;
  contextGatherer: ContextGathererLike;
  modelInvoker: ModelInvokerLike;
  policy: AutoDecisionPolicy;
  logger: LoggerLike;
  lang: Lang;
  t: I18n;
}

/** One reviewable operation.  `displaySubject` is what the user may see;
 *  `promptSubject` is the exact evidence handed to the model. */
export interface ApprovalRequest {
  toolName: string;
  /** Localized primary label, used in titles and decision reasons. */
  label: string;
  /** Localized subject label ("Command", "Code", "File"). */
  subjectLabel: string;
  /** Subject used by the model prompt. */
  promptSubject: string | (() => string);
  /** Some reviews must omit conversation excerpts even when globally enabled. */
  includeContext?: boolean;
  writes?: readonly WriteTarget[];
  promptSubjectLabel: string;
  /** Subject rendered in the confirmation dialog and block text. */
  displaySubject: string;
  personal?: PersonalReview;
  service?: boolean;
  /** Only a direct Bash command, never stdin, Eval or file evidence. */
  semantic?: CommandEvidence;
  scopeExclusion?: ScopeExclusion;
  cwdUnchanged?: () => boolean;
  behaviorLabels: string[];
  /** Each subject needs its own grant. An empty list disables memory. */
  grants: readonly GrantSubject[];
  /** Includes targets omitted from a partial file review because they already had grants. */
  requiredGrants?: readonly GrantSubject[];
  cwd: string;
  rememberScope: "session" | "both";
  /** Overrides the default "Dangerous command" dialog title. */
  title?: string;
  /** Only a person can approve these requests. A model verdict is advisory. */
  manualReview?: "critical" | "path-only";
}

export type ApprovalSource =
  | "allowlist"
  | "model"
  | "user"
  | "no-ui"
  | "no-verdict"
  | "grant-revoked"
  | "target-changed"
  | "aborted";

export function cancelledResult(): AgentToolResult {
  return { content: [{ type: "text", text: "(aborted)" }], details: { aborted: true } };
}

export type ApprovalOutcome =
  | { allowed: true; source: "allowlist" | "model" | "user" | "personal"; commit?: () => AgentToolResult | undefined }
  | { allowed: false; source: ApprovalSource; result: AgentToolResult };

/** Per-session in-flight analysis count so parallel calls do not clear each
 *  other's status indicator. */
const activeAnalyses = new WeakMap<object, number>();

function beginAnalysisStatus(owner: object, ctx: ExtensionCtx, text: string): void {
  const active = (activeAnalyses.get(owner) ?? 0) + 1;
  activeAnalyses.set(owner, active);
  ctx.ui.setStatus("smart-approve", text);
}

function endAnalysisStatus(owner: object, ctx: ExtensionCtx): void {
  const active = Math.max(0, (activeAnalyses.get(owner) ?? 1) - 1);
  if (active === 0) {
    activeAnalyses.delete(owner);
    ctx.ui.setStatus("smart-approve", undefined);
  } else {
    activeAnalyses.set(owner, active);
  }
}

/**
 * Shared decision flow.  Stateless per call; collaborators are injected so
 * parallel calls cannot share per-request analysis state.
 */
export class ApprovalFlow {
  constructor(private readonly deps: ApprovalDeps) {}

  async decide(
    request: ApprovalRequest,
    ctx: ExtensionCtx,
    signal?: AbortSignal,
  ): Promise<ApprovalOutcome> {
    const { config, logger, t } = this.deps;
    const sessionId = sessionIdOf(ctx);
    const lifetime = this.deps.lifetimes?.signal(sessionId);
    const turns = this.deps.lifetimes;
    const turn = turns?.pending(sessionId);
    signal = reviewSignal(signal, ctx.signal, lifetime, turn, this.deps.reviewSettingsSignal?.());
    // A direct SDK enqueue may precede message_start and skip input entirely.
    let initiallyQueued: boolean | undefined;
    try { initiallyQueued = ctx.hasPendingMessages?.(); } catch { return this.aborted(); }
    const historyChanged = watchReviewHistory(ctx);
    const stale = () => {
      if (signal?.aborted || sessionIdOf(ctx) !== sessionId) return true;
      if (historyChanged()) {
        turns?.invalidateTurn(sessionId);
        return true;
      }
      try {
        if (initiallyQueued !== false || ctx.hasPendingMessages?.() === false) return false;
      } catch { /* lost queue visibility */ }
      turns?.invalidateTurn(sessionId);
      return true;
    };
    const rangeReady = !!request.semantic?.workflowRange;
    const owner = lifetime ?? ctx;
    const initialMode = config.mode;
    const diagnostics = request.toolName === "bash" ? diagnosticsFor(owner) : undefined;
    const event = diagnostics?.begin(initialMode);
    const personal = request.personal;
    const benchmark = sessionId && personal?.benchmark && personal.unchanged && !request.manualReview &&
      config.rememberDecisions && config.contextMaxChars > 0 && initialMode === "auto" && ctx.hasUI
      ? benchmarkReview(turn ?? owner, ctx, sessionId, request.cwd, personal.benchmark, personal.unchanged) : undefined;
    if (personal && benchmark) personal.repeat = benchmark.repeat;
    if (event) {
      event.exclusion = request.manualReview ? "critical" : request.service ? "service" : request.scopeExclusion;
      if (personal) event.personal = personal.api ? "api" : personal.scope;
      if (benchmark) event.benchmark = benchmark.repeat ? "repeat" : "first";
    }
    const plan = () => reviewPlan(config, ctx.hasUI === true, request.manualReview !== undefined, initialMode);
    const remember = config.rememberDecisions && request.grants.length > 0;
    const selector = config.model;
    const root = request.semantic ? projectRoot(ctx) : undefined;
    let semantic: RuleReview | undefined;

    // Recheck after waiting. Only an explicit grant covering every target
    // can spare the next caller its own review.
    const preflight = (): ApprovalOutcome | undefined => {
      if (stale()) return this.aborted();
      const invalid = this.validateTargets(request);
      if (invalid) return invalid;
      const pending = this.pendingGrants(request, sessionId);
      if (pending === undefined) return this.revokedGrant();
      if (remember && pending.length === 0) {
        logger.log(`${request.toolName}: remembered decision allows review`);
        return { allowed: true, source: "allowlist", commit: () =>
          this.pendingGrants(request, sessionId)?.length === 0 ? undefined : this.revokedGrant().result };
      }
      const current = plan();
      if (current.kind === "blocked") return this.noUI(request, current.reason);
      semantic = undefined;
      if (initialMode === "interactive" && config.mode === initialMode && remember && config.rememberDecisions &&
          root && sessionId && ctx.hasUI && ctx.ui.select && !request.manualReview && request.semantic && this.deps.rules) {
        if (selector !== config.model || root !== projectRoot(ctx)) return this.aborted();
        if (rangeReady && !turns?.workflowReady(ctx)) return this.aborted();
        semantic = this.deps.rules.review(sessionId, request.cwd, request.semantic, selector, root);
        if (event) noteSelection(event, semantic);
        if (semantic.match) {
          const match = semantic.match;
          const rules = this.deps.rules;
          return { allowed: true, source: "allowlist", commit: () => {
            if (match.forms?.[0]?.workflow && !turns?.workflowReady(ctx)) return cancelledResult();
            try {
              rules.use(match, sessionId);
            } catch {
              return this.revokedGrant().result;
            }
            if (event) event.result = "reused";
            logger.log(`${request.toolName}: confirmed scope reused`);
          } };
        }
      }
    };

    const review = async (): Promise<ApprovalOutcome> => {
      const early = preflight();
      if (early) return early;
      const start = plan();
      if (personal?.grant && start.kind === "auto" && ctx.hasUI) {
        if (initiallyQueued) return this.aborted();
        return { allowed: true, source: "personal" };
      }
      const enabled = usesModel(config.llmAnalysis, start);
      const compact = start.kind === "auto" && !start.askOnDeny;
      // Only scope and operation names enter the chat prompt. No stored permissions or IDs.
      const advice = semantic ? {
        scope: semantic.scope, operations: semantic.operations, suggestWords: !!semantic.form.words && !!ctx.ui.editor,
      } : compact ? "compact" : undefined;
      const analysis = enabled ? await this.analyze(request, ctx, owner, signal, advice, event) : null;
      if (stale() || (benchmark?.repeat && !benchmark.current())) return this.aborted();
      if (analysis?.activity && request.displaySubject.toLowerCase().includes(analysis.activity)) {
        delete analysis.activity;
      }

      const current = plan();
      if (current.kind === "blocked") return this.noUI(request, current.reason);
      const decision = this.deps.policy.decide(analysis);
      if (event && enabled) noteVerdict(event, analysis, decision);
      const prompt = (note?: string) => inReviewTurn(owner, DIALOG, signal, async () => {
        const stopped = preflight();
        if (stopped) return stopped;
        if (!ctx.hasUI) return this.noUI(request, "interactive");
        const unavailable = !config.rememberDecisions ? t.scopeMemoryOff
          : !sessionId ? t.scopeSessionMissing : !ctx.ui.select ? t.scopeSelectorMissing : undefined;
        const hint = scopeNote(t, request, semantic, config.mode === "auto", unavailable);
        if (event) event.prompt = request.manualReview ? "mandatory" : current.kind === "human" ? "interactive"
          : decision ? "veto" : "no-verdict";
        return this.askUser(request, analysis, decision, enabled, ctx, stale, signal,
          [hint, note].filter(Boolean).join("\n"), semantic?.storageError ? undefined : semantic, event);
      });
      if (current.kind === "human") return prompt();
      if (!decision) {
        if (current.askOnMissing) return prompt();
        return this.block(request, "no-verdict", t.blockedNoVerdictNoUI, t.decisionSourceNoVerdictNoUI);
      }
      if (decision.verdict === "block" && current.askOnDeny) return prompt(t.autoDenyReviewNote);
      if (decision.verdict === "allow") {
        const invalid = this.validateApproval(request, sessionId);
        if (invalid) return invalid;
      }
      return this.applyAutoDecision(request, decision, analysis, ctx);
    };

    const reviewOrQueue = () => {
      if (!remember || plan().kind !== "human") return review();
      const subjects = request.grants.map(subject => typeof subject === "string" ? subject : subject.paths);
      return inReviewTurn(owner, JSON.stringify([request.toolName, request.cwd, subjects]), signal, review);
    };
    const outcome = await reviewOrQueue();
    const finish = (result: ApprovalOutcome) => {
      if (benchmark && result.source === "user" && !signal?.aborted && config.mode === initialMode) {
        benchmark.finish(result.allowed);
      }
      if (event) diagnostics?.finish(event, result, logger);
    };
    if (!outcome.allowed) {
      finish(outcome);
      return outcome;
    }
    // Record a successful grant or consent only after the final checks at dispatch.
    const dispatch = (): ApprovalOutcome => {
      if (stale() || (benchmark?.repeat && !benchmark.current())) return this.aborted();
      if (outcome.source === "personal") {
        // Some hosts expose branch messages but no leaf cursor or input events.
        const current = this.deps.contextGatherer.gather(ctx, config.contextMaxChars);
        const initial = personal?.context;
        if (!current || !initial || current.truncated || current.firstUser !== initial.firstUser ||
            current.previousUser !== initial.previousUser || current.currentUser !== initial.currentUser) return this.aborted();
      }
      const invalid = this.validateApproval(request, sessionId);
      if (invalid) return invalid;
      const stopped = outcome.commit?.();
      if (!stopped) return outcome;
      const aborted = stopped.details && typeof stopped.details === "object" && "aborted" in stopped.details;
      return { allowed: false, source: aborted ? "aborted" : "grant-revoked", result: stopped };
    };
    return { ...outcome, commit: () => {
      const result = dispatch();
      finish(result);
      return result.allowed ? undefined : result.result;
    } };
  }

  private noUI(request: ApprovalRequest, reason: NoUIReason): ApprovalOutcome {
    const { t, logger } = this.deps;
    logger.log(`${request.toolName}: blocked (no UI, ${reason})`);
    const sources = {
      mandatory: request.manualReview === "path-only" ? t.pathOnlyReview : t.decisionSourceMandatoryReview,
      interactive: t.decisionSourceNoUI,
      "headless-disabled": t.decisionSourceAutoHeadless,
    };
    return this.block(request, "no-ui", t.blockedNoUI, sources[reason]);
  }

  /** Run the configured model.  Failures are logged and become "no verdict";
   *  they never auto-allow. */
  private async analyze(
    request: ApprovalRequest,
    ctx: ExtensionCtx,
    owner: object,
    signal?: AbortSignal,
    chatReview?: ChatReview,
    event?: ReviewEvent,
  ): Promise<RiskAnalysis | null> {
    const { config, contextGatherer, modelInvoker, logger, t } = this.deps;
    if (modelInvoker.canAnalyze?.(ctx, config.model) === false) {
      if (event) event.issue = "unavailable";
      return null;
    }

    beginAnalysisStatus(owner, ctx, t.analyzing);
    try {
      const include = request.includeContext !== false && config.contextMaxChars > 0;
      const context = request.personal?.context !== undefined ? request.personal.context
        : include ? contextGatherer.gather(ctx, config.contextMaxChars) : null;
      const contextSection = include ? contextGatherer.format(context, t) : "";
      const task = context?.currentUser === undefined ? context?.firstUser : context.currentUser;
      const advice = request.personal && !request.manualReview && task?.trim() && contextSection &&
        ctx.hasUI && config.mode === "auto" ? request.personal : undefined;
      const labels = advice ? [...request.behaviorLabels, `Operation trace (partial, check original): ${advice.trace}`]
        : request.behaviorLabels;
      const repeat = !!advice?.repeat && !context?.truncated;
      if (repeat) labels.push("Task-local benchmark history: a human approved a prior invocation on this SSH route with " +
        "the same directory, launcher and script path. Arguments, time limits and outputs may differ. Not a grant.");
      logger.log(
        `${request.toolName}: analyzeRisk behaviors=[${request.behaviorLabels.join(",")}]`,
      );
      return await modelInvoker.analyze(
        typeof request.promptSubject === "function" ? request.promptSubject() : request.promptSubject,
        request.promptSubjectLabel,
        labels,
        contextSection,
        advice && advice.scope !== "mixed" ? diagnosticAdvice(t, advice.scope, repeat) : t,
        config.model,
        signal,
        ctx,
        chatReview,
        event ? issue => { event.issue ??= issue; } : undefined,
      );
    } catch {
      if (event) event.issue = "provider-error";
      logger.log(`${request.toolName}: LLM analysis failed`);
      return null;
    } finally {
      endAnalysisStatus(owner, ctx);
    }
  }

  private applyAutoDecision(
    request: ApprovalRequest,
    decision: PolicyDecision,
    analysis: RiskAnalysis | null,
    ctx: ExtensionCtx,
  ): ApprovalOutcome {
    const { logger, t } = this.deps;
    const detail = modelDetail(analysis);
    logger.log(
      `${request.toolName}: auto decision=${decision.verdict} reason=${decision.reason} (${request.label})`,
    );
    if (decision.verdict === "allow") {
      ctx.ui.notify?.(t.autoAllowedByModel(request.label, detail), "info");
      return { allowed: true, source: "model" };
    }
    ctx.ui.notify?.(t.autoBlockedByModel(request.label, detail), "warning");
    return {
      allowed: false,
      source: "model",
      result: this.error(
        `${t.autoBlockedByModel(request.label, detail)}\n${request.subjectLabel}: ${request.displaySubject}`,
        { blocked: true, reason: "auto" },
      ),
    };
  }

  private async askUser(
    request: ApprovalRequest,
    analysis: RiskAnalysis | null,
    decision: PolicyDecision | null,
    enabled: boolean,
    ctx: ExtensionCtx,
    stale: () => boolean,
    signal?: AbortSignal,
    reviewNote?: string,
    semantic?: RuleReview,
    event?: ReviewEvent,
  ): Promise<ApprovalOutcome> {
    const { config, allowList, logger, t, rules } = this.deps;
    // A host notification failure must not change the result of a completed grant save.
    const notify = (message: string, level: "info" | "warning") => {
      try {
        ctx.ui.notify?.(message, level);
      } catch {
        logger.log(`${request.toolName}: unable to display approval notification`);
      }
    };
    const remember = config.rememberDecisions && request.grants.length > 0;
    const sessionId = sessionIdOf(ctx);
    const selector = config.model;
    const activity = !semantic?.form.words && semantic?.project && semantic.project === request.cwd && !semantic.storageError && analysis?.activity
      ? { scope: semantic.scope, project: semantic.project, model: config.model, activity: analysis.activity }
      : undefined;
    let suggestion;
    if (rules && activity && semantic) {
      try {
        const item = rules.suggestion(activity);
        if (item) {
          suggestion = {
            hint: t.suggestionHint(item),
            review: () => reviewSuggestion(ctx, t, rules, item, signal, analysis?.proposedRule,
              { form: semantic.form, command: request.displaySubject }),
          };
        }
      } catch {
        notify(t.ruleStorageError, "warning");
      }
    }
    const body = (workflowDetails?: string) => formatReviewBody(request, analysis, {
      workflowDetails,
      remember: remember && !!(ctx.ui.select || ctx.ui.approve),
      reviewNote, hasVerdict: !!decision, enabled,
    }, t);
    // A request for one line may match a range, but cannot create a useful new one.
    const range = semantic?.workflowRange;
    const workflow = range && range.limit.max > 1 ? {
      max: range.limit.max,
      body: body([describeForms(t, [range]), t.ruleModel(selector),
        ...(semantic.project !== request.cwd ? [`${t.ruleProject} = ${JSON.stringify(semantic.project)}`] : [])].join("\n")),
    } : undefined;
    let extension;
    if (semantic?.extension) {
      const { source, option, from, to } = semantic.extension;
      const { id, text, scope } = source.rule;
      const level = { session: t.ruleSession, project: t.ruleProject, global: t.ruleGlobal }[source.level];
      const revise = text.split(/\D+/).includes(String(from));
      if (!revise || ctx.ui.editor) {
        const details = [t.extendLimit(id, option, from, to),
          `${level} · ${scope} · cwd = ${JSON.stringify(source.directory ?? request.cwd)}`,
          describeForms(t, [semantic.form]), t.extensionDisclosure].join("\n");
        extension = { details, text, revise };
      }
    }
    const outcome = await confirmWithRemember(
      ctx,
      request.title ?? t.confirmTitle(request.label),
      body(),
      t,
      remember,
      request.rememberScope,
      signal,
      semantic ? { scope: `${semantic.scope} · ${JSON.stringify(request.cwd)}\n${describeForms(t, [semantic.form])}`,
        text: semantic.form.words ? undefined : analysis?.proposedRule ?? t.ruleDefault,
        word: semantic.form.words?.[0], suggestions: analysis?.suggestedWords,
        fixed: !semantic.form.limit && !semantic.form.words, extension, workflow }
        : undefined,
      suggestion,
    );
    if (stale()) return this.aborted();
    if (range && !this.deps.lifetimes?.workflowReady(ctx)) return this.aborted();
    if (!outcome.ok) {
      logger.log(`${request.toolName}: user denied — ${request.label}`);
      return {
        allowed: false,
        source: "user",
        result: this.error(t.userDenied(request.label), {
          denied: true,
          reason: request.label,
          source: "user",
        }),
      };
    }

    const invalid = this.validateApproval(request, sessionId);
    if (invalid) return invalid;
    if (semantic && (config.mode !== "interactive" || selector !== config.model || !ctx.hasUI ||
        !config.rememberDecisions)) return this.aborted();
    if (semantic?.project && semantic.project !== projectRoot(ctx)) return this.changedTarget();
    let remembered = outcome.remember;
    let saved: string | ManagedRule | undefined;
    if (outcome.remember === "extend" || outcome.remember === "similar" || outcome.remember === "workflow") {
      if (!semantic || !sessionId || !ctx.hasUI || !rules) return this.aborted();
      if (!!semantic.form.words !== !!outcome.words) return this.aborted();
      // A workflow range comes only from the local inspection and its dedicated menu choice.
      const form = outcome.remember === "workflow" ? range
        : outcome.words ? { ...semantic.form, words: outcome.words } : semantic.form;
      if (!form || (outcome.remember === "workflow" && (!workflow || !semantic.project))) return this.aborted();
      try {
        saved = outcome.remember === "extend" ? rules.extend(semantic, sessionId, outcome.rule)
          : rules.add(sessionId, request.cwd, semantic.scope, config.model, outcome.rule, form, semantic.project,
            !form.workflow && outcome.rule === analysis?.proposedRule ? activity?.activity : undefined);
      } catch {
        notify(t.ruleStorageError, "warning");
        return this.revokedGrant(t.ruleStorageError);
      }
      if (event) event.save = "created";
      notify(t.ruleSaved(typeof saved === "string" ? saved : saved.rule.id), "info");
    } else if (remembered === "session") {
      for (const subject of request.grants) {
        allowList.rememberSession(request.toolName, subject, request.cwd, sessionId);
      }
    } else if (remembered === "permanent" &&
        !allowList.rememberPermanent(request.toolName, request.grants, request.cwd)) {
      remembered = "none";
      logger.log(`${request.toolName}: permanent grant save failed`);
      notify(t.grantSaveFailed, "warning");
    }

    if (activity && sessionId && ctx.hasUI && rules) {
      try {
        rules.record(activity, sessionId);
      } catch {
        notify(t.ruleStorageError, "warning");
      }
    }
    logger.log(
      `${request.toolName}: user allowed (remember=${remembered}, model=${decision ? "verdict" : "no-verdict"})`,
    );
    if (saved && sessionId && rules) {
      return { allowed: true, source: "user", commit: () => {
        if (remembered === "workflow" && !this.deps.lifetimes?.workflowReady(ctx)) return cancelledResult();
        if (!rules.hasGrant(sessionId, saved)) return this.revokedGrant().result;
      } };
    }
    if (remembered === "session" || remembered === "permanent") {
      return { allowed: true, source: "user", commit: () =>
        this.pendingGrants(request, sessionId)?.length === 0 ? undefined : this.revokedGrant().result };
    }
    return { allowed: true, source: "user" };
  }

  private block(
    request: ApprovalRequest,
    source: ApprovalSource,
    reasonText: (label: string) => string,
    sourceText: string,
  ): ApprovalOutcome {
    return {
      allowed: false,
      source,
      result: this.error(
        `${reasonText(request.label)}\n${sourceText}\n${request.subjectLabel}: ${request.displaySubject}`,
        { blocked: true, reason: source },
      ),
    };
  }

  /** A missing grant outside the displayed review invalidates the whole batch. */
  private pendingGrants(request: ApprovalRequest, sessionId?: string): readonly GrantSubject[] | undefined {
    const { config, allowList } = this.deps;
    const all = request.requiredGrants ?? request.grants;
    const pending = config.rememberDecisions
      ? allowList.unapproved(request.toolName, all, request.cwd, sessionId)
      : all;
    if (request.requiredGrants) {
      const displayed = new Set(request.grants);
      if (pending.some(subject => !displayed.has(subject))) return undefined;
    }
    return pending;
  }

  private validateTargets(request: ApprovalRequest): ApprovalOutcome | undefined {
    if (request.personal?.unchanged && !request.personal.unchanged()) return this.changedTarget();
    if (request.cwdUnchanged && !request.cwdUnchanged()) return this.changedTarget();
    if (request.writes && !unchangedWrites(request.writes)) return this.changedTarget();
  }

  private validateApproval(request: ApprovalRequest, sessionId?: string): ApprovalOutcome | undefined {
    const invalid = this.validateTargets(request);
    if (invalid) return invalid;
    if (request.requiredGrants && this.pendingGrants(request, sessionId) === undefined) return this.revokedGrant();
  }

  private revokedGrant(message = this.deps.t.grantRevoked): Extract<ApprovalOutcome, { allowed: false }> {
    return {
      allowed: false,
      source: "grant-revoked",
      result: this.error(message, { blocked: true, reason: "grant-revoked" }),
    };
  }

  private changedTarget(): ApprovalOutcome {
    return {
      allowed: false,
      source: "target-changed",
      result: this.error(this.deps.t.targetChanged, { blocked: true, reason: "target-changed" }),
    };
  }

  private aborted(): ApprovalOutcome {
    return {
      allowed: false,
      source: "aborted",
      result: cancelledResult(),
    };
  }

  private error(text: string, details: Record<string, unknown>): AgentToolResult {
    return { content: [{ type: "text", text }], details, isError: true };
  }
}

/** Local evidence only. A missing reviewer verdict is explained separately. */
function scopeNote(t: I18n, request: ApprovalRequest, review: RuleReview | undefined, auto: boolean, unavailable?: string): string | undefined {
  if (request.manualReview || (!request.semantic && !request.scopeExclusion)) return;
  if (auto) return t.scopeAuto;
  if (request.scopeExclusion === "unresolved-ssh") return t.sshScopeHint;
  if (request.scopeExclusion === "loop") return t.scopeLoop;
  if (request.scopeExclusion === "syntax") return t.scopeSyntax;
  if (!review) return unavailable;
  if (review.storageError) return t.ruleStorageError;
  const limit = review.workflowRange?.limit ?? review.form.limit;
  if (limit && review.exceededLimit) return t.scopeExceeded(limit.option, review.exceededLimit.requested, review.exceededLimit.max);
  return review.operations?.length ? t.scopeCompound : t.scopeMiss;
}

/** A compact, user-visible fingerprint of the model verdict. */
export function modelDetail(analysis: RiskAnalysis | null): string {
  const risk = analysis?.risk?.trim();
  const recommend = analysis?.recommend?.trim();
  return `risk=${risk || "unknown"}, recommend=${recommend || "unknown"}`;
}
