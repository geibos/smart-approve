import { forEachChild, parse, type Command, type SyntaxNode } from "unbash";
import { apiRead } from "./api-reads";
import { diagnosticSource, type Diagnostic } from "./diagnostic-forms";
import { readFilter } from "./read-filters";
import { benchmarkShape } from "./benchmark";

interface Options {
  remote: boolean;
  sudoDocker: boolean;
  apiReads: boolean;
  transport?: (source: string) => { trace: string; grant?: Diagnostic };
}

interface Workflow {
  trace: string;
  grant?: Diagnostic;
  api?: boolean;
  benchmark?: string;
}

// The spelling matters as much as the decoded value. Reject skipped shell syntax,
// concatenation, escaping and expansions even when the parser found a value.
function literalWords(node: Command, source: string, remote: boolean): string[] | undefined {
  const name = node.name;
  if (!name || node.prefix.length || node.suffix.length > 20 || !/^[a-z][\w-]*$/.test(name.text) ||
      source.slice(node.pos, name.end) !== name.text) return;
  const argv = [name.text];
  let end = name.end;
  for (const arg of node.suffix) {
    if (arg.type !== "Word" || !/^ +$/.test(source.slice(end, arg.pos))) return;
    const raw = source.slice(arg.pos, arg.end);
    if (raw.length > 2048 || /[\x00-\x1f\x7f]/.test(raw)) return;
    if (/^[\w.,/@%:=-]+$/.test(raw)) argv.push(raw);
    else if (/^(?:'[^']*'|"[^"$`\\!]*")$/.test(raw)) argv.push(raw.slice(1, -1));
    else if (remote && name.text === "cd" && /^~\/[\w./-]+$/.test(raw)) argv.push(raw);
    else return;
    end = arg.end;
  }
  if (end === node.end) return argv;
}

function setup(words: readonly string[], remote: boolean): boolean {
  const [program, operand, last] = words;
  if (program === "set") return (words.length === 2 && /^-(e|eu|ue)$/.test(operand)) ||
    (words.length === 3 && /^-(?:e?u?|ue)o$/.test(operand) && last === "pipefail");
  if (!remote) return false;
  if (program === "echo") return words.length === 2 && /^[\w][\w .:-]{0,80}$/.test(operand);
  if (program === "test" && (/^-[dsf]$/.test(operand))) return words.length === 3 && relative(last);
  if (words.length !== 2) return false;
  if (program === "cd") return relative(operand.replace(/^~\//, ""));
  return program === "readlink" && relative(operand);
}

function relative(path: string): boolean {
  return /^[\w][\w.-]*(?:\/[\w][\w.-]*)*$/.test(path);
}

function singleLiteral(node: Command, value: string): boolean {
  return !node.prefix.length && node.suffix.length === 1 && node.suffix[0].type === "Word" && node.suffix[0].text === value;
}

/** Non-authorizing evidence. Never include arguments, paths or arbitrary names. */
function effect(node: Command): string {
  const exe = node.name?.text;
  const verb = node.args[0]?.text;
  switch (exe) {
    case "sudo": case "doas": return "privilege";
    case "cd": case "exit": case "continue": return exe;
    case "set": return singleLiteral(node, "-C") ? "set:noclobber" : "set:check-options";
    case "umask": return singleLiteral(node, "077") ? "private-umask" : "umask:check-options";
    case "systemd-run": case "taskset": return `${exe}:execute`;
    case "grep": case "tail": case "cat": return `${exe}:check-inputs`;
    case "rm": case "rip": case "rmdir": case "unlink": return "delete";
    case "git": return /^(?:push|commit|merge|switch|reset|clean)$/.test(verb) ? "repository-change" : "git:check-options";
    case "docker": case "systemctl": case "kubectl":
      if (/^(?:start|stop|kill|restart|reload|scale|apply|delete|rm|rmi)$/.test(verb)) return "service-change";
      if (/^(?:exec|run|build)$/.test(verb)) return "execute";
      return `${exe}:check-options`;
    case "curl": case "wget": case "glab": case "gh": case "ssh": case "scp": return "network";
    case "tee": case "cp": case "mv": case "mkdir": case "touch": return "write";
    case "bash": case "sh": case "eval": case "node": case "bun": case "python": case "python3": return "execute";
    case "jq": case "sed": case "awk": return `${exe}:check-program`;
    default: return node.name ? "unknown" : "assignment";
  }
}

/** Only the complete foreground list may pass. Unknown branches and nested
 * execution still contribute evidence to a single review of the original text. */
export function inspectWorkflow(source: string, options: Options): Workflow {
  if (source.length > 128_000 || source.includes("\0")) return { trace: "limit" };
  const { remote, apiReads, sudoDocker } = options;
  const trace: string[] = [];
  let complete = source.length <= 16_384;
  let sourceSeen = false, elevated = false, api = false;
  let nonApi = false, conditional = false, projector = false, newline = false;
  let ssh = false, errexit = false, requests = 0;
  let count = 0, end = 0, remaining = 4096;
  let benchmark: string | undefined;
  const limit = Symbol("workflow limit");

  function nested(node: SyntaxNode, depth: number): void {
    if (--remaining < 0 || depth > 48 || trace.length >= 96) throw limit;
    if (node.type === "Command") trace.push(effect(node));
    if (node.type === "CommandExpansion" || node.type === "ProcessSubstitution") trace.push("substitution");
    if (node.type === "Redirect" || node.type === "HereDoc" || node.type === "HereString") trace.push("redirect");
    forEachChild(node, child => nested(child, depth + 1));
  }

  function classify(node: Command, filter: boolean, pipeline: boolean): string | undefined {
    if (node.name?.text === "ssh" && options.transport) {
      const last = node.suffix.at(-1);
      const stop = last?.type === "HereDoc" ? last.closing?.end ?? node.end : node.end;
      const child = options.transport(source.slice(node.pos, stop));
      if (!child.grant || pipeline || last?.type === "HereDoc") complete = false;
      elevated ||= child.grant === "sudo-docker";
      requests++;
      ssh = sourceSeen = true;
      return child.trace;
    }
    const words = literalWords(node, source, remote);
    if (!words) return;
    if (filter) {
      if (words[0] === "jq" || words[0] === "awk") {
        if (projector) return;
        projector = true;
      }
      return readFilter(words) ? words[0] : undefined;
    }
    projector = false;
    if (!pipeline && (remote || apiReads) && setup(words, remote)) {
      if (words[0] === "set" && words[1].includes("e")) errexit = true;
      return words[0];
    }
    const read = diagnosticSource(words, sudoDocker);
    if (read) {
      sourceSeen = nonApi = true;
      elevated ||= read === "sudo-docker";
      return read === "sudo-docker" ? "sudo:docker-read" : `${words[0]}:read`;
    }
    const client = !remote && apiReads && apiRead(words);
    if (client) {
      requests++;
      sourceSeen = api = true;
      return `${client}:read`;
    }
  }

  try {
    const script = parse(source);
    if (script.errors?.length || !script.commands.length) return { trace: "syntax" };
    if (remote && source.includes("python") && source.includes(".jsonl")) {
      benchmark = benchmarkShape(script);
    }
    for (const statement of script.commands) {
      if (statement.background) complete = false;
      const chain = statement.command;
      if (chain.type === "AndOr") conditional = true;
      let separator = end ? "list" : "start";
      for (const part of chain.type === "AndOr" ? chain.commands : [chain]) {
        if (part.type === "Pipeline" && part.prefixes.length) complete = false;
        for (const node of part.type === "Pipeline" ? part.commands : [part]) {
          if (++count > 48 || trace.length >= 96) throw limit;
          const gap = source.slice(end, node.pos);
          const op = gap.trim();
          if (gap.includes("\n")) newline = true;
          if (separator === "start" ? !/^ *$/.test(gap) : separator === "list" ? !/^ *(?:; *\n?|\n) *$/.test(gap) :
              separator === "pipe" ? !/^ *\| *$/.test(gap) : !/^ *&& *$/.test(gap)) complete = false;
          if (end) trace.push(!op || op === ";" ? ";" : /^(?:\|\|?|&&|\|&|&)$/.test(op) ? op : "control");
          const label = node.type === "Command" ? classify(node, separator === "pipe", part.type === "Pipeline") : undefined;
          if (label) trace.push(label);
          else {
            complete = false;
            if (node.type !== "Command") trace.push("control");
            nested(node, 0);
          }
          end = node.end;
          separator = "pipe";
        }
        separator = "condition";
      }
    }
  } catch (error) {
    return { trace: error === limit ? `${trace.join(" ")} [incomplete]` : "syntax" };
  }
  const tail = source.slice(end);
  const result: Workflow = { trace: trace.join(" "), benchmark };
  // Even without a pipe, a conditional external lookup can reveal a prior
  // local result. Do not mix local and API reads or infer independence across &&.
  if (errexit && requests > 1) return result;
  if ((api && (nonApi || conditional)) || (ssh && (api || nonApi || conditional))) return result;
  if (newline && !api && !remote && !ssh) return result;
  if (sourceSeen && complete && (remote || api ? /^ *\n? *$/ : /^ *$/).test(tail)) {
    result.grant = elevated ? "sudo-docker" : "read";
    result.api = api;
  }
  return result;
}
