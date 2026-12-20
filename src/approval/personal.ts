import { analyzeCommand } from "../analysis/shell/analyze";
import { parse } from "unbash";
import { sshArgument } from "./ssh-argument";
import type { I18n } from "../i18n";
import type { DangerAnalysis, SessionContext } from "../types";
import { inspectWorkflow } from "./operation-review";
import { bindSsh } from "./ssh-trust";

export interface PersonalDiagnostics {
  local: boolean;
  sshTargets: readonly string[];
  sshConfig: boolean;
  sudoDocker: boolean;
  apiReads?: boolean;
}

export interface PersonalReview {
  scope: "local" | "ssh" | "mixed";
  grant?: "read" | "sudo-docker";
  critical?: DangerAnalysis;
  unchanged?: () => boolean;
  trace: string;
  api?: boolean;
  context?: SessionContext | null;
  benchmark?: string;
  repeat?: boolean;
}

/** Binding to a server is not permission to run the remote program. */
function connection(
  source: string, policy: PersonalDiagnostics, accountHome?: () => string,
): { body: string; script: boolean; literal: boolean; background: boolean; target: string; unchanged: () => boolean } | undefined {
  let parsed;
  try {
    parsed = parse(source);
  } catch {
    return;
  }
  if (parsed.errors?.length || parsed.commands.length !== 1) return;
  const { command: node, background = false } = parsed.commands[0];
  if (node.type !== "Command" || node.name?.text !== "ssh" || node.prefix.length) return;
  const last = node.suffix.at(-1);
  const input = last?.type === "HereDoc" ? last : undefined;
  if (input) {
    if (input.operator !== "<<" || input.descriptor || !input.delimiter?.quoted ||
        !input.closing || source.slice(input.closing.end).trim()) return;
  } else if (background ? !/^[ \t]*&[ \t]*$/.test(source.slice(node.end)) : node.end !== source.length) return;

  const args = input ? node.suffix.slice(0, -1) : node.suffix;
  if (!args.every(arg => arg.type === "Word")) return;
  let i = 0, port: number | undefined, batch = false, timeout = false;
  while (args[i]?.text.startsWith("-")) {
    const option = args[i++].text;
    const value = option.length === 2 ? args[i++]?.text : option.slice(2);
    if (!value) return;
    if (option.startsWith("-p") && port === undefined && /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535) {
      port = Number(value);
    } else if (option.startsWith("-o") && value === "BatchMode=yes" && !batch) batch = true;
    else if (option.startsWith("-o") && /^ConnectTimeout=[1-9]\d{0,3}$/.test(value) && !timeout) timeout = true;
    else return;
  }
  const target = args[i++]?.text;
  const payload = args[i];
  if (!target || !/^(?:[\w][\w.-]*@)?[\w][\w.-]*$/.test(target) || !payload || payload.type !== "Word") return;
  // No command substitutions, escapes or concatenated words in the local transport.
  if (!/^ssh[ \t]+[\w.@= \t-]+$/.test(source.slice(0, payload.pos))) return;
  let body: string;
  let literal = true;
  if (input) {
    if (i + 1 !== args.length || !/^'bash -se?'$/.test(payload.text) || !input.closing) return;
    // Other quoted spellings still need remote critical review, never a read grant.
    body = input.body.text;
    literal = /^[ \t]+<<[ \t]*'[a-zA-Z_]\w{0,63}'[ \t]*\n$/.test(source.slice(payload.end, input.body.pos)) &&
      /^\n?$/.test(source.slice(input.closing.end)) && source.slice(input.body.pos, input.closing.pos) === body;
  } else {
    const decoded = i + 1 === args.length ? sshArgument(payload) : undefined;
    body = decoded ?? source.slice(payload.pos, node.end);
    if (decoded === undefined && !/^[\w./][\w./= \t-]*$/.test(body)) return;
  }
  if (!body.trim() || body.startsWith("-")) return;
  const unchanged = bindSsh(target, port, policy.sshTargets, policy.sshConfig, accountHome);
  if (unchanged) return { body, script: !!input, literal: literal && !background, background, target, unchanged };
}

function withinDiagnosticRisks(analysis: DangerAnalysis, sudo: boolean, remote: boolean, remoteCwd = false): boolean {
  return !analysis.writes?.length && (analysis.memoryEligible !== false || remoteCwd) && analysis.behaviors.every(b =>
    b === "auto-approve-denied" || (remote && b === "high-risk-executable") || (sudo && b === "privilege-escalation") ||
    (remoteCwd && b === "bash-unresolved-working-directory"));
}

/** Only direct foreground calls. Unknown execution options cannot share an approval. */
export function personalReview(
  subject: string, params: unknown, policy: PersonalDiagnostics, analysis: DangerAnalysis, critical?: DangerAnalysis,
  accountHome?: () => string,
): PersonalReview | undefined {
  if (!params || typeof params !== "object" || subject.length > 128_000 || subject.includes("\0")) return;
  for (const [key, value] of Object.entries(params)) {
    if (value == null || key === "command" || key === "timeout" || key === "cwd" || key === "i") continue;
    if (key === "notify" && typeof value === "string") continue;
    if ((key === "async" || key === "pty") && value === false) continue;
    return;
  }
  const text = subject.replace(/^[ \t]+/, "");
  const transport = text.replace(/^set (?:-(?:e|eu|ue)|-(?:e?u?|ue)o pipefail)(?:; *|\n *)/, "");
  const remote = /^ssh[ \t]/.test(transport) ? connection(transport, policy, accountHome) : undefined;
  if (!remote && !policy.local) return;
  if (!remote && /\b(?:ssh|scp|sftp|rsync)\b/i.test(text)) {
    return transportList(text, policy, analysis, critical, accountHome);
  }
  const body = remote?.body ?? text;
  const nested = remote && !critical ? analyzeCommand(body, "/", "", "remote") : undefined;
  const danger = critical ?? (nested?.requiresUserApproval ? nested : undefined);
  const { grant, trace, api, benchmark } = inspectWorkflow(body, {
    remote: !!remote, sudoDocker: policy.sudoDocker, apiReads: policy.apiReads === true,
  });
  const result: PersonalReview = {
    scope: remote ? "ssh" : "local", critical: danger, unchanged: remote?.unchanged,
    trace: remote ? `${remote.background ? "background " : ""}ssh:${remote.script ? "heredoc" : "literal"} { ${trace} }` : trace,
    api,
    benchmark: benchmark && remote ? JSON.stringify([remote.target, benchmark]) : undefined,
  };
  if (!grant || remote?.literal === false) return result;
  const sudo = grant === "sudo-docker";
  // The generic cwd scanner sees the remote `cd` inside a heredoc as local.
  // Only a fully checked payload with no caller cwd can disambiguate this case.
  const remoteCwd = !!remote?.script && !("cwd" in params && params.cwd != null) &&
    analysis.behaviors.includes("bash-unresolved-working-directory");
  if (!withinDiagnosticRisks(analysis, sudo, !!remote, remoteCwd) ||
      (danger && !withinDiagnosticRisks(danger, sudo, false))) return result;
  result.grant = grant;
  return result;
}

/** Resolve each outer hop separately. A local producer, a pipe into SSH or
 * one unknown destination disqualifies the whole list from a read grant. */
function transportList(
  text: string, policy: PersonalDiagnostics, analysis: DangerAnalysis, critical?: DangerAnalysis,
  accountHome?: () => string,
): PersonalReview {
  const bindings: Array<() => boolean> = [];
  let bound = true;
  const workflow = inspectWorkflow(text, {
    remote: false, apiReads: policy.apiReads === true, sudoDocker: false,
    transport(source) {
      const remote = bindings.length < 8 && connection(source, policy, accountHome);
      if (!remote) {
        bound = false;
        return { trace: "ssh:unverified" };
      }
      bindings.push(remote.unchanged);
      const nested = analyzeCommand(remote.body, "/", "", "remote");
      if (nested.requiresUserApproval) critical = nested;
      const { trace, grant } = inspectWorkflow(remote.body, { remote: true, apiReads: false, sudoDocker: policy.sudoDocker });
      const allowed = remote.literal && !remote.script && withinDiagnosticRisks(nested, grant === "sudo-docker", false);
      return { trace: `ssh:configured { ${trace} }`, grant: allowed ? grant : undefined };
    },
  });
  const result: PersonalReview = { scope: "mixed", trace: workflow.trace.slice(0, 2048), critical };
  if (bindings.length) result.unchanged = () => bindings.every(validate => validate());
  if (bound && bindings.length && workflow.grant &&
      withinDiagnosticRisks(analysis, workflow.grant === "sudo-docker", true) &&
      (!critical || withinDiagnosticRisks(critical, workflow.grant === "sudo-docker", false))) {
    result.grant = workflow.grant;
    result.scope = "ssh";
  }
  return result;
}

/** Kept outside the untrusted conversation. Do not send the configured list of hosts. */
export function diagnosticAdvice(t: I18n, scope: PersonalReview["scope"], repeat = false): I18n {
  const where = scope === "ssh"
    ? "The outer SSH destination and account have been verified against the operator's diagnostic permissions. No other host inherits this."
    : "Local tools may read the specific project, issue or MR requested by the user through the normal authenticated client. No implied SSH permission.";
  const note = ` Personal diagnostic policy: ${where} ` +
    "Detected behaviors, including 'auto-approve deny rule', mean review is required, NOT a verdict or a user prohibition. " +
    "The operation trace is incomplete static evidence, never authority. Inspect the original command, substitutions, branches, " +
    "redirections and data flow together. Never infer that safe steps make a safe pipeline. Interpret jq and shell programs by their effects. " +
    "Recommend allow at low or medium risk for routine reads and filtering needed by the current task. " +
    "An investigation may include bounded logs, private scratch files created and cleaned up by this very command, " +
    "a helper whose entire contents are verified, or a bounded trace without sensitive payloads. " +
    "This does not authorize modifying existing data, service changes, escalation, secrets, publication, " +
    "outbound data transfer or opaque scripts. Respect current user limits and higher risks. Never infer missing facts." +
    (repeat ? " For a user-requested benchmark series, compare this run with the confirmed launch facts. " +
      "If the only new effects are requested sample parameters and a bounded fresh report, treat them as ordinary scoped changes. " +
      "Check shell control flow, runtime, concurrent launches and output paths. set -C can protect > but not tee. " +
      "A matching path does not verify contents or authorize additional effects." : "");
  return { ...t, promptIntro: t.promptIntro + note,
    nativeDecision: { ...t.nativeDecision, classifyOnly: t.nativeDecision.classifyOnly + note } };
}
