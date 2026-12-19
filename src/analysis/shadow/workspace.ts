import type { Effect, Operation } from "./model";
import { classifyRepository, hasGitlabHost } from "./repository";

/** Operator-supplied local facts only. cwd and roots are absolute POSIX paths
 * (empty cwd means unknown). Roots match exactly, never by Git discovery.
 * Paths use letters, digits, '_', '.', '-' and single '/' separators; no '..'.
 * origin is a DNS hostname, not a remote URL. targets are case-sensitive
 * [user@]host[:port] tokens: omitted fields match only omitted fields. */
export interface Workspace {
  readonly cwd: string;
  readonly repositories?: readonly { readonly root: string; readonly origin: string }[];
  readonly targets?: readonly string[];
}

/** Directory at invocation, including a command-local git -C. A mapping or
 * listing is lexical evidence, not verification of a filesystem or endpoint. */
export interface LocationFact {
  readonly directory?: "initial" | "changed" | "unknown";
  readonly repository?: "mapped" | "unknown" | "conflict";
  readonly target?: "listed" | "unlisted" | "unknown";
}

// undefined: local but cwd unknown (an absolute path can recover it).
// null: remote or unmodelled shell state; no local mappings are applicable.
type Place = string | undefined | null;
interface Flow { readonly success: Place; readonly failure: Place }
type Argv = readonly string[];
const maxPath = 4096;
const maxEntries = 1024;
const shellChanges: Record<string, true> = {
  pushd: true, popd: true, export: true, unset: true, set: true, alias: true, unalias: true, source: true, ".": true,
  read: true, eval: true, command: true, builtin: true, declare: true, typeset: true, readonly: true, local: true,
  shopt: true, trap: true, enable: true, hash: true, getopts: true, mapfile: true, readarray: true,
};

/** Check the external JSON shape before building indexes. Invalid hints confer no evidence. */
export function isWorkspaceHints(value: unknown): value is Omit<Workspace, "cwd"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if ("targets" in value && (!Array.isArray(value.targets) || value.targets.length > maxEntries ||
    !value.targets.every(item => typeof item === "string" && item.length <= 512))) return false;
  if ("repositories" in value && (!Array.isArray(value.repositories) || value.repositories.length > maxEntries ||
    !value.repositories.every(item => item && typeof item === "object" && typeof item.root === "string" &&
      item.root.length <= maxPath && typeof item.origin === "string" && item.origin.length <= 253))) return false;
  return true;
}

function merge(a: Place, b: Place): Place {
  if (a === b) return a;
  return a === null || b === null ? null : undefined;
}

function unchanged(place: Place): Flow {
  return { success: place, failure: place };
}

// Never collapse '..' across a possible symlink, expand '~' or consult CDPATH.
function resolve(base: Place, path: string | undefined): Place {
  if (base === null) return null;
  if (!path || path.length > maxPath || !/^[\w./][\w./-]*$/.test(path) || path.includes("//") || /(?:^|\/)\.\.(?:\/|$)/.test(path)) return;
  const absolute = path.startsWith("/");
  if (!absolute && !base) return;
  const full = absolute ? path : base === "/" ? `/${path}` : `${base}/${path}`;
  if (full.length > maxPath) return;
  return full.replace(/\/\.(?=\/|$)/g, "").replace(/\/$/, "") || "/";
}

function indexOrigins(input: Workspace["repositories"]): ReadonlyMap<string, string | null | undefined> {
  const origins = new Map<string, string | null | undefined>();
  if (!input || input.length > maxEntries) return origins;
  for (const { root, origin } of input) {
    const path = resolve(undefined, root);
    if (!path) continue;
    const host = hasGitlabHost(["glab", "api", "--hostname", origin]) ? origin.toLowerCase() : undefined;
    // Keep conflicting entries ambiguous regardless of their order.
    origins.set(path, origins.has(path) && origins.get(path) !== host ? null : host);
  }
  return origins;
}

function usesOrigin(argv: Argv, i: number, effect: Effect): boolean {
  // Endpoint recognition and host routing are different facts. A single
  // relative endpoint can have a known route even if its effect is unknown.
  if (argv[0] === "glab" && argv[1] === "api") {
    i = hasGitlabHost(argv) ? 4 : 2;
    if (argv[i] === "-X" || argv[i] === "--method") {
      if (!/^(?:GET|POST|PUT|PATCH|DELETE)$/.test(argv[i + 1])) return false;
      i += 2;
    }
    return argv.length === i + 1 && /^[\w][\w./?%&=+-]*$/.test(argv[i]);
  }
  if (argv[0] === "glab") {
    return argv[1] === "mr" && (effect === "network" || (effect === "write" && argv.length === 4 && /^[1-9]\d*$/.test(argv[3])));
  }
  const verb = argv[i++];
  if (effect === "unknown" || verb === "push") return false;
  if (verb === "config" && (argv[i] === "--global" || argv[i] === "--system")) return false;
  if (verb !== "ls-remote") return true;
  while (argv[i]?.startsWith("-")) i++;
  return argv[i] === "origin";
}

// parseOperations already validated the transport option subset and single body.
function sshTarget(argv: Argv): string | undefined {
  let login = "", port = "";
  const end = argv.length - 2;
  let i = 1;
  while (i < end) {
    const option = argv[i++];
    const value = option.length === 2 ? argv[i++] : option.slice(2);
    switch (option.slice(0, 2)) {
      case "-l": login = `${value}@`; break;
      case "-p": port = `:${value}`; break;
      case "-o": break;
      default: return;
    }
  }
  if (i === end && argv[i]) return login + argv[i] + port;
}

/** Reuse only the personal mappings, never the execution state of an earlier call. */
export class WorkspaceIndex {
  readonly initial: Place;
  readonly origins: ReadonlyMap<string, string | null | undefined>;
  readonly targets?: ReadonlySet<string>;

  constructor(workspace: Workspace) {
    this.initial = resolve(undefined, workspace.cwd);
    this.origins = indexOrigins(workspace.repositories);
    if (workspace.targets && workspace.targets.length <= maxEntries && workspace.targets.every(t => t.length <= 512)) {
      this.targets = new Set(workspace.targets);
    }
  }
}

export function inspectWorkspace(root: Operation, workspace: Workspace | WorkspaceIndex): ReadonlyMap<Operation, LocationFact> {
  const facts = new Map<Operation, LocationFact>();
  const { initial, origins, targets } = workspace instanceof WorkspaceIndex ? workspace : new WorkspaceIndex(workspace);
  let routingChanged = false;
  let remaining = 4096, words = 65_536, units = 1_048_576;
  const limit = Symbol("limit");

  function directory(cwd: Place): LocationFact["directory"] {
    return !cwd || !initial ? "unknown" : cwd === initial ? "initial" : "changed";
  }

  function repository(cwd: Place, argv: Argv | undefined, i: number, effect: Effect): LocationFact["repository"] {
    if (routingChanged || !cwd || !argv) return "unknown";
    const origin = origins.get(cwd);
    if (origin === undefined || !usesOrigin(argv, i, effect)) return "unknown";
    if (origin === null || (argv[0] === "glab" && hasGitlabHost(argv) && argv[3].toLowerCase() !== origin)) return "conflict";
    return "mapped";
  }

  function command(node: Operation, cwd: Place): Flow {
    if (node.assignment) return unchanged(node.scalar && !/^(?:GITLAB|GLAB|SSH)_/.test(node.scalar.name) ? cwd : null);
    const argv = node.issue ? undefined : node.argv;
    const name = (node.argv ?? node.partialArgv)?.[0];
    if (name === "git" || name === "glab") {
      let place = argv ? cwd : undefined;
      let i = 1;
      let effect: Effect = "unknown";
      if (name === "git") {
        const words = argv ?? node.partialArgv ?? node.argv;
        if (words?.[i] === "--no-pager") i++;
        if (words?.[i] === "-C") {
          place = resolve(cwd, argv?.[i + 1]);
          i += 2;
        }
        if (words?.[i] === "--no-pager") i++;
        const verb = words?.[i];
        if (!verb || verb.startsWith("-")) place = undefined;
        const config = verb === "config" || verb === "remote";
        if (argv && (config || (place && origins.has(place)))) effect = classifyRepository(argv).effect;
        // Subshells isolate cwd, not a change to the repository's configuration.
        if (config && effect !== "read" && cwd !== null) routingChanged = true;
      } else if (argv?.[1] === "mr" && place && origins.has(place)) {
        effect = classifyRepository(argv).effect;
      }
      facts.set(node, { directory: directory(place), repository: repository(place, argv, i, effect) });
      return unchanged(cwd);
    }
    facts.set(node, { directory: directory(cwd) });
    if (name === "cd") {
      const i = argv?.[1] === "--" ? 2 : 1;
      const path = argv?.length === i + 1 ? argv[i] : undefined;
      return { success: resolve(cwd, path), failure: cwd };
    }
    if (!name || Object.hasOwn(shellChanges, name) || (name === "printf" && (!argv || argv[1]?.startsWith("-v")))) return unchanged(null);
    return unchanged(cwd);
  }

  function walk(node: Operation, cwd: Place, depth: number): Flow {
    if (depth > 48 || --remaining < 0) throw limit;
    const args = node.partialArgv ?? node.argv;
    if (args) {
      words -= args.length;
      if (words < 0) throw limit;
      let holes = 0;
      for (const word of args) {
        if (word === undefined) holes++;
        else units -= word.length;
      }
      if (units < 0) throw limit;
      // Other expansions may write shell variables (e.g. ${name:=value}).
      if (holes !== (node.quotedHoles?.length ?? 0)) cwd = null;
    }
    const { children, operators } = node;
    const next = (child: Operation, place: Place) => walk(child, place, depth + 1);
    switch (node.kind) {
      case "list": {
        let flow = unchanged(cwd);
        for (let i = 0; i < children.length; i++) {
          const result = next(children[i], merge(flow.success, flow.failure));
          if (operators?.[i] !== "&") flow = result;
        }
        return flow;
      }
      case "conditional": {
        // && and || associate left-to-right. Retain the paths that skipped
        // the right side as well as its own success and failure paths.
        let flow = next(children[0], cwd);
        for (let i = 1; i < children.length; i++) {
          if (operators?.[i - 1] === "&&") {
            const right = next(children[i], flow.success);
            flow = { success: right.success, failure: merge(flow.failure, right.failure) };
          } else {
            const right = next(children[i], flow.failure);
            flow = { success: merge(flow.success, right.success), failure: right.failure };
          }
        }
        return flow;
      }
      case "pipeline": {
        let last = unchanged(cwd);
        for (const child of children) last = next(child, cwd);
        // A prefixed command or a shell with lastpipe can affect the caller.
        return unchanged(merge(cwd, merge(last.success, last.failure)));
      }
      case "compound": {
        for (let i = 0; i < children.length; i++) {
          next(children[i], node.subshell || i < (node.substitutions ?? 0) ? cwd : null);
        }
        return unchanged(node.subshell ? cwd : null);
      }
      case "command":
        for (const child of children) next(child, cwd);
        return command(node, cwd);
      case "ssh": {
        const route = cwd !== null && targets && node.argv && !node.issue ? sshTarget(node.argv) : undefined;
        facts.set(node, { target: !route ? "unknown" : targets?.has(route) ? "listed" : "unlisted" });
        for (const child of children) next(child, null);
        return unchanged(cwd);
      }
      case "opaque": return unchanged(null);
    }
  }

  try {
    walk(root, initial, 0);
  } catch (error) {
    if (error !== limit) throw error;
    facts.clear();
  }
  return facts;
}
