import { forEachChild, parse, type AndOr, type Assignment, type CompoundList, type ParsedScript, type PipelineNode, type SyntaxNode, type Word } from "unbash";
import type { Operation } from "./model";

type Node = ParsedScript | CompoundList | AndOr | PipelineNode;
type Issue = NonNullable<Operation["issue"]>;
const limit = Symbol("limit");

function opaque(start: number, end: number, issue: Issue): Operation {
  return { kind: "opaque", start, end, issue, children: [] };
}

function literal(word: Word): string | undefined {
  // Tilde expansion isn't a distinct word part. Quoted stars and dollars are data.
  if (word.text.startsWith("~")) return;
  const assignment = word.text.includes("~") && /^\w+=/.test(word.text);
  if (!word.parts) return assignment && /[=:]~/.test(word.text) ? undefined : word.value;
  for (const part of word.parts) {
    if (part.type === "Literal" && !(assignment && /[=:]~/.test(part.text))) continue;
    if (part.type === "SingleQuoted") continue;
    if (part.type === "AnsiCQuoted" && !part.value.includes("\uFFFD")) continue;
    if (part.type === "DoubleQuoted" && part.parts.every(child => child.type === "Literal")) continue;
    return;
  }
  return word.value;
}

// These names can be synthesized by the shell, change its behavior or redirect
// repository discovery. An ordinary assignment is not evidence for any of them.
const special: Record<string, true> = {
  _: true, CDPATH: true, COLUMNS: true, COPROC: true, DIRSTACK: true, ENV: true, EUID: true, FCEDIT: true,
  FIGNORE: true, FUNCNAME: true, FUNCNEST: true, GLOBIGNORE: true, GROUPS: true, HOME: true, HOSTFILE: true,
  HOSTNAME: true, HOSTTYPE: true, IFS: true, IGNOREEOF: true, INPUTRC: true, LANG: true, LANGUAGE: true,
  LINENO: true, LINES: true, LOGNAME: true, MACHTYPE: true, MAPFILE: true, OLDPWD: true, OPTARG: true,
  OPTERR: true, OPTIND: true, OSTYPE: true, PATH: true, PIPESTATUS: true, POSIXLY_CORRECT: true, PPID: true,
  PROMPT_COMMAND: true, PS0: true, PS1: true, PS2: true, PS3: true, PS4: true, PWD: true, RANDOM: true,
  REPLY: true, SECONDS: true, SHELL: true, SHELLOPTS: true, SHLVL: true, SRANDOM: true, TERM: true,
  TIMEFORMAT: true, TMOUT: true, TMPDIR: true, TZ: true, UID: true, USER: true, ZDOTDIR: true,
  argv: true, path: true, pipestatus: true, status: true,
};

function scalarLiteral(part: Assignment): Operation["scalar"] {
  const { name, value } = part;
  if (part.append || part.index || value.type !== "Word" || value.text.length > 1024) return;
  if (!/^[A-Za-z_]\w{0,63}$/.test(name) || Object.hasOwn(special, name) ||
      /^(?:BASH|COMP_|EPOCH|GIT_|HIST|LC_|LD_|MAIL|READLINE_|ZSH)/.test(name)) return;
  // Unquoted tilde also expands after ':' in assignment values. Avoid ANSI-C
  // decoding here: a decoded NUL need not reach the command as part of a word.
  if (value.parts) {
    if (value.parts.some(p => p.type === "AnsiCQuoted" || (p.type === "Literal" && p.text.includes("~")))) return;
  } else if (value.text.includes("~")) return;
  const data = literal(value);
  if (data !== undefined) return { name, value: data };
}

// A reference names one scalar; true marks a quoted substitution with no known value.
function quotedHole(word: Word): string | true | undefined {
  if (word.parts?.length !== 1) return;
  const quote = word.parts[0];
  if (quote.type !== "DoubleQuoted" || quote.parts.length !== 1) return;
  const scalar = /^"\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})"$/.exec(word.text);
  if (scalar) return scalar[1] ?? scalar[2];
  if (word.text.startsWith('"$(') && !word.text.startsWith('"$((') && word.text.endsWith(')"')) return true;
}

function sshPayload(words: readonly (string | undefined)[], args: readonly SyntaxNode[]): { body?: string; issue?: Issue } {
  let port = false, login = false, batch = false, timeout = false;
  let i = 1;
  while (words[i]?.startsWith("-")) {
    const option = words[i++]!;
    const value = option.length === 2 ? words[i++] : option.slice(2);
    if (!value) return { issue: "unsupported" };
    switch (option[1]) {
      case "p":
        if (port || !/^[1-9]\d*$/.test(value) || Number(value) > 65535) return { issue: "unsupported" };
        port = true;
        break;
      case "l":
        if (login || !/^\w[\w.-]*$/.test(value)) return { issue: "unsupported" };
        login = true;
        break;
      case "o":
        if (!batch && value === "BatchMode=yes") batch = true;
        else if (!timeout && /^ConnectTimeout=[1-9]\d*$/.test(value) && Number(value.slice("ConnectTimeout=".length)) <= 2147483647) timeout = true;
        else return { issue: "unsupported" };
        break;
      default:
        return { issue: "unsupported" };
    }
  }

  const destination = words[i];
  if (destination === undefined) {
    const host = args[i - 1];
    // A dynamic option must not shift the following word into the destination slot.
    if (words.length > i + 2 || (host?.type === "Word" && /^['"\\]*-/.test(host.text))) return { issue: "unsupported" };
    if (host?.type !== "Word" || !quotedHole(host)) return { issue: "target" };
  } else {
    if (!/^(?:\w[\w.-]*@)?\w[\w.-]*$/.test(destination)) return { issue: "target" };
    if (login && destination.includes("@")) return { issue: "unsupported" };
  }
  const body = words[i + 1];
  if (destination === undefined) return { issue: "target", body: body?.startsWith("-") ? undefined : body };
  if (words.length !== i + 2 || body === "" || body?.startsWith("-")) return { issue: "unsupported" };
  return body === undefined ? { issue: "dynamic" } : { body };
}

/** Check the transport grammar after filling a destination, without parsing another body. */
export function hasSshPayload(words: readonly string[]): boolean {
  return sshPayload(words, []).body !== undefined;
}

/** This is syntax only: even a literal SSH destination says nothing about trust or shell dialect. */
export function parseOperations(source: string): Operation {
  if (source.length > 128_000) return opaque(0, source.length, "limit");
  if (source.includes("\0")) return opaque(0, source.length, "syntax");
  const bodies = new Map<string, ParsedScript>();
  let remaining = 4096;

  function count(depth: number): void {
    if (depth > 48 || --remaining < 0) throw limit;
  }

  function convert(node: Node, text: string, depth: number): Operation {
    count(depth);
    const { pos: start, end } = node;
    const next = (child: Node) => convert(child, text, depth + 1);
    if (node.type === "Script" || node.type === "CompoundList") {
      if (node.type === "Script") {
        if (node.errors?.length) {
          if (node.errors.some(error => error.message.includes("nesting depth exceeded"))) throw limit;
          return opaque(start, end, "syntax");
        }
        // Decoded backticks have their own coordinates, not a slice of this shell.
        if (node.source !== undefined) return opaque(start, end, "unsupported");
      }
      const { commands } = node;
      if (!commands.length) return opaque(start, end, "unsupported");
      if (commands.length === 1 && !commands[0].background) return next(commands[0].command);
      const operators: string[] = [];
      const children = commands.map((statement, i) => {
        if (i) {
          const previous = commands[i - 1];
          const gap = text.slice(previous.end, statement.pos);
          operators.push(previous.background ? "&" : /^(?:[ \t]|\\\n)*;/.test(gap) ? ";" : "\n");
        }
        return next(statement.command);
      });
      const issue = commands.some(statement => statement.background) ? "control" : undefined;
      return { kind: "list", start, end, children, operators, issue };
    }
    if (node.type === "Pipeline" || node.type === "AndOr") {
      const kind = node.type === "Pipeline" ? "pipeline" : "conditional";
      const issue = node.type === "Pipeline" && node.prefixes.length ? "control" : undefined;
      return { kind, start, end, children: node.commands.map(next), operators: node.operators, issue };
    }

    // Descend through words, tests, assignments and unsupported control structures.
    // Stop at each nested executable subtree so it is converted exactly once.
    const children: Operation[] = [];
    let substitutions = 0;
    function collect(child: SyntaxNode, level: number): void {
      switch (child.type) {
        case "Script": case "CompoundList": case "Command": case "Redirected":
          if (child.type === "Script") substitutions++;
          children.push(convert(child, text, level));
          return;
        default:
          count(level);
          forEachChild(child, part => collect(part, level + 1));
      }
    }
    forEachChild(node, child => collect(child, depth + 1));

    let issue: Operation["issue"];
    const redirects = node.type === "Command" || node.type === "Redirected" ? node.redirects.map(redir => {
      const fd = redir.descriptor;
      const operator = (fd ? text.slice(fd.pos, fd.end) : "") + redir.operator;
      if (redir.type === "HereDoc") {
        issue = redir.closing ? "unsupported" : "syntax";
        return { operator };
      }
      const target = redir.target && literal(redir.target);
      if (target === undefined || fd?.type === "FileDescriptorVariable") issue ??= "dynamic";
      if (redir.type === "HereString") issue ??= "unsupported";
      return { operator, target };
    }) : undefined;
    const span = { start, end, redirects: redirects?.length ? redirects : undefined };
    if (node.type !== "Command") {
      const command = node.type === "Redirected" ? node.command : node;
      const subshell = command.type === "Subshell" ? true : undefined;
      return { kind: "compound", ...span, children, substitutions, subshell, issue: issue ?? "control" };
    }
    const assignment = node.prefix.some(part => part.type === "Assignment") ? true : undefined;
    if (!node.name) {
      const first = node.prefix[0];
      const scalar = node.prefix.length === 1 && first.type === "Assignment" && !span.redirects && !children.length
        ? scalarLiteral(first) : undefined;
      return { kind: "command", ...span, children, substitutions, assignment, scalar, issue: issue ?? "unsupported" };
    }
    if (assignment) issue ??= "unsupported";

    const words: (string | undefined)[] = [];
    let quotedHoles: number[] | undefined;
    let scalarRefs: { index: number; name: string }[] | undefined;
    function append(word: SyntaxNode): void {
      const value = word.type === "Word" ? literal(word) : undefined;
      if (value === undefined && word.type === "Word") {
        const hole = quotedHole(word);
        if (hole) (quotedHoles ??= []).push(words.length);
        if (!assignment && typeof hole === "string" && hole.length <= 64) {
          (scalarRefs ??= []).push({ index: words.length, name: hole });
        }
      }
      words.push(value);
    }
    append(node.name);
    for (const arg of node.args) append(arg);
    const args = words.every((word): word is string => word !== undefined) ? { argv: words } : { partialArgv: words, quotedHoles, scalarRefs };
    if (words[0] !== "ssh") {
      if (!args.argv) issue ??= "dynamic";
      return { kind: "command", ...span, ...args, children, substitutions, issue };
    }

    const payload = sshPayload(words, node.args);
    const remote: Operation[] = [];
    const { body } = payload;
    if (body) {
      let script = bodies.get(body);
      if (!script) {
        script = parse(body);
        bodies.set(body, script);
      }
      remote.push(convert(script, body, depth + 1));
    }
    if (!children.length) return { kind: "ssh", ...span, ...args, children: remote, issue: payload.issue ?? issue };
    // The redirects and substitutions belong to the local shell, outside SSH.
    const localIssue = issue ?? "dynamic";
    const remoteIssue = payload.issue === localIssue ? undefined : payload.issue;
    children.push({ kind: "ssh", start, end, ...args, children: remote, issue: remoteIssue });
    return { kind: "compound", ...span, children, substitutions, issue: localIssue };
  }

  try {
    return convert(parse(source), source, 0);
  } catch (error) {
    return opaque(0, source.length, error === limit || error instanceof RangeError ? "limit" : "syntax");
  }
}
