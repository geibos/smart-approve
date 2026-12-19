import { matchesReviewRule } from "../shell/auto-approve-rules";
import { classifyFilter } from "./filters";
import type { Classification, Effect, Operation } from "./model";
import { classifyRepository, hasGitlabHost } from "./repository";

type Argv = readonly string[];
const NAME = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;
const PATH = /^[\w./][\w./-]*$/;
const LINES = /^(?:[1-9]|[1-4]\d|50)$/;

// Independent subset of the stdin forms identified by OpenClaw (MIT)
// a05f2cf174d3cfd347633f213d8ec741e6e74ce0, exec-safe-bin-policy.ts.
// No basename normalization, implicit files, output operands or follow mode.
function stdinOnly(argv: Argv): boolean {
  const [cmd, a, b] = argv;
  const n = argv.length;
  switch (cmd) {
    case "wc": return n === 1 || (n === 2 && /^-[clmwL]+$/.test(a));
    case "uniq": return n === 1 || (n === 2 && /^-[cdu]$/.test(a));
    case "head": case "tail":
      return n === 1 || (n === 2 && /^(?:-n?|-{2}lines=)[1-9]\d{0,5}$/.test(a))
        || (n === 3 && a === "-n" && /^[1-9]\d{0,5}$/.test(b));
    case "tr":
      return n === 3 && (a === "-d" || /^[^-]/.test(a)) && /^[^-]/.test(b);
    case "cut": {
      const i = a === "-d" && b?.length === 1 && argv[3]?.startsWith("-f") ? 3 : 1;
      return (n === i + 1 && /^-[fcb][1-9]\d{0,5}$/.test(argv[i]))
        || (n === i + 2 && /^-[fcb]$/.test(argv[i]) && /^[1-9]\d{0,5}$/.test(argv[i + 1]));
    }
    default: return false;
  }
}

// Local rules: Smart Approve (MIT) 294845efc6ebbcf8f5c5ccbcb2f4e9dd40e24d52,
// src/testing/workflow-replay.ts A–C and src/approval/command-form.ts.
// Diagnostic sample bound, not a user grant.
// Identifying these argv shapes cannot establish endpoint or task authority.
function docker(argv: Argv): Effect {
  const [, verb, a, b, c] = argv;
  switch (verb) {
    case "ps": return argv.length === 2 || (argv.length === 3 && a === "-a") ? "read" : "unknown";
    case "logs": {
      if (argv.length !== 5) return "unknown";
      const first = a === "--tail" || a === "-n";
      if (!first && b !== "--tail" && b !== "-n") return "unknown";
      return NAME.test(first ? c : a) && LINES.test(first ? b : c) ? "read" : "unknown";
    }
    case "run": case "exec": return "execute";
    case "restart": case "stop": case "start": return "state";
    case "rm": case "rmi": return "destructive";
    default: return "unknown";
  }
}

function journal(argv: Argv): Effect {
  if (/^--vacuum-(?:size|time|files)(?:=|$)/.test(argv[1])) return "destructive";
  if (argv[1] === "--rotate") return "state";
  let i = 1;
  if (argv[i] === "--no-pager") i++;
  if (argv[i] === "-u" && NAME.test(argv[i + 1])) i += 2;
  const lines = argv[i++];
  if (lines === "-n" && i + 1 === argv.length && LINES.test(argv[i])) return "read";
  return i === argv.length && lines.startsWith("--lines=") && LINES.test(lines.slice(8)) ? "read" : "unknown";
}

// Local Kubernetes subset of the 2026-12-19 design, “One catalogue, multiple sources”.
// No arbitrary API paths, credentials, context changes, templates or plugins.
function kubernetes(argv: Argv): Effect {
  let i = 1;
  const namespace = argv[i] === "-n";
  if (namespace && NAME.test(argv[i + 1])) i += 2;
  switch (argv[i++]) {
    case "get":
      if (!/^(?:pods?|deployments?|services?|nodes?)$/.test(argv[i++])) return "unknown";
      if (i < argv.length && NAME.test(argv[i])) i++;
      if (!namespace && argv[i] === "-n" && NAME.test(argv[i + 1])) i += 2;
      if (argv[i] === "-o" && /^(?:wide|json|yaml)$/.test(argv[i + 1])) i += 2;
      return i === argv.length ? "read" : "unknown";
    case "delete": return "destructive";
    case "apply": case "patch": case "create": return "write";
    case "exec": case "run": return "execute";
    case "scale": return "state";
    default: return "unknown";
  }
}

// Shell state and nested execution: OMP bash-approval-policy.ts (MIT)
// 8894f6f8e14a056e48b35d0c8d3dd7067f8b2cb2. Never strip a wrapper.
function classify(argv: Argv): Classification {
  const [cmd, arg] = argv;
  switch (cmd) {
    case "git": case "glab": return classifyRepository(argv);
    case "jq": case "grep": case "rg": case "sed": case "awk": return classifyFilter(argv);
    case "docker": return { family: "docker", effect: docker(argv) };
    case "journalctl": return { family: "journal", effect: journal(argv) };
    case "kubectl": return { family: "kubernetes", effect: kubernetes(argv) };
    case "sort": case "tree":
      if (arg === "-o" && argv.length >= 3) return { family: "local", effect: "write" };
      break;
    case "date":
      if (/^(?:-s|--set)(?:=|$)/.test(arg)) return { family: "local", effect: "state" };
      return { family: "local", effect: argv.length === 1 ? "metadata" : "unknown" };
    case "pwd": case "id": case "whoami": case "hostname":
      if (argv.length === 1) return { family: "local", effect: "metadata" };
      break;
    case "uname":
      if (argv.length === 1 || (argv.length === 2 && arg === "-a")) return { family: "local", effect: "metadata" };
      break;
    case "ls": {
      const i = /^-[laAh]+$/.test(arg) ? 2 : 1;
      if (argv.length === i || (argv.length === i + 1 && PATH.test(argv[i]))) return { family: "local", effect: "metadata" };
      break;
    }
    case "rm": case "rmdir": case "unlink": case "shred": return { family: "local", effect: "destructive" };
    case "sudo": case "su": case "doas": case "chmod": case "chown": return { family: "local", effect: "privilege" };
    case "cd": case "export": case "set": case "unset": case "alias":
      return { family: "local", effect: "state" };
    case "tee": {
      if (argv.length === 1) return { family: "stdin", effect: "filter" };
      const file = arg === "-a" || arg === "--" ? argv[2] : arg;
      return { family: "local", effect: file && !file.startsWith("-") ? "write" : "unknown" };
    }
    case "touch": case "mkdir": case "cp": case "mv": case "dd":
      return { family: "local", effect: "write" };
    case "sh": case "bash": case "zsh": case "env": case "command": case "exec": case "eval": case "xargs":
    case "python": case "python3": case "node": case "bun": case "source": case ".":
      return { family: "other", effect: "execute" };
    default:
      if (stdinOnly(argv)) return { family: "stdin", effect: "filter" };
  }
  return { family: "other", effect: "unknown" };
}

/** Shadow evidence only. Flattening is for negative rules, never for matching a positive shape. */
export function classifyCommand(argv: readonly string[]): Classification {
  const result = classify(argv);
  // Do not run the legacy sed program regex on shadow input. Bound the remaining
  // negative checks, including decoded remote arguments, before joining words.
  let size = 0;
  for (const word of argv) {
    size += word.length + 1;
    if (size > 512) return { ...result, restricted: true };
  }
  const segment = argv.join(" ").trim();
  return /^(sed|rg)\b/.test(segment) || matchesReviewRule(segment) ? { ...result, restricted: true } : result;
}

/** Holes are never replaced by guessed values. A quoted directory can preserve
 * the verb's position without establishing which repository will be accessed. */
export function classifyOperation(node: Operation): Classification {
  if (node.assignment) return { family: "local", effect: "state" };
  if (node.argv) {
    const result = classifyCommand(node.argv);
    if (!node.resolvedWords || result.effect !== "unknown") return result;
    // A resolved operand outside the literal grammar must not erase a known hazard.
  }
  const words = node.partialArgv;
  if (!words?.[0]) return { effect: "unknown", family: "other" };
  const hole = words.indexOf(undefined);
  const directory = words[1] === "--no-pager" ? 3 : 2;
  if (words[0] === "git" && words[directory - 1] === "-C" && hole === directory && node.quotedHoles?.includes(hole)) {
    const next = words.indexOf(undefined, hole + 1);
    const rest = words.slice(hole + 1, next < 0 ? words.length : next) as string[];
    const known = classifyCommand(["git", ...rest]);
    return next < 0 ? known : hazardOnly(known);
  }
  const prefix = words.slice(0, hole) as string[];
  const result = classifyCommand(prefix);
  if ((prefix[0] === "sort" || prefix[0] === "tree") && prefix[1] === "-o") {
    return { ...result, effect: "write" };
  }
  if (result.family === "gitlab" && prefix[1] === "api") {
    const explicit = hasGitlabHost(prefix);
    const i = explicit ? 4 : 2;
    const method = prefix[i] === "-X" || prefix[i] === "--method" ? prefix[i + 1] : undefined;
    const effect = method === "DELETE" ? "destructive" : method && /^(POST|PUT|PATCH)$/.test(method) ? "write" : "unknown";
    return { ...result, effect, context: explicit ? undefined : "origin" };
  }
  return hazardOnly(result);
}

function hazardOnly(result: Classification): Classification {
  switch (result.effect) {
    case "write": case "state": case "execute": case "privilege": case "destructive":
      return result;
    default:
      return { ...result, effect: "unknown" };
  }
}
