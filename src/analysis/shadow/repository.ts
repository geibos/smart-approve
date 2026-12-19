import type { Classification, Effect } from "./model";

type Argv = readonly string[];
const PATH = /^[\w./][\w./-]*$/;
const NAME = /^[\w][\w.-]{0,127}$/;
const REF = /^(?!.*\.\.)[\w][\w.-]*(?:\/[\w][\w.-]*)*(?:[~^]\d{0,5})?$/;
const KEY = /^[a-zA-Z][\w-]*(?:\.[\w-]+)+$/;

function relativePath(path: string): boolean {
  return PATH.test(path) && !path.startsWith("/") && !/(?:^|\/)\.\.(?:\/|$)/.test(path);
}

function history(argv: Argv, i: number, verb: string): Effect {
  let revisions = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      for (i++; i < argv.length; i++) if (!relativePath(argv[i])) return "unknown";
      return "read";
    }
    if (/^--output(?:=|$)/.test(arg)) return "write";
    if (/^(?:--stat|--name-only|--name-status)$/.test(arg)) continue;
    if (verb === "log" && /^(?:--oneline|--graph|--decorate|-[1-9]\d{0,5})$/.test(arg)) continue;
    if (verb === "diff" && /^(?:--cached|--staged)$/.test(arg)) continue;
    if (verb === "show") {
      if (++revisions > 1) return "unknown";
      const colon = arg.indexOf(":");
      if (colon >= 0 && !relativePath(arg.slice(colon + 1))) return "unknown";
      if (!REF.test(colon < 0 ? arg : arg.slice(0, colon))) return "unknown";
    } else {
      if (REF.test(arg)) {
        if (++revisions > 2) return "unknown";
        continue;
      }
      const range = arg.split(/\.{2,3}/, 3);
      if (revisions || range.length !== 2 || !range.every(ref => REF.test(ref))) return "unknown";
      revisions = 2;
    }
  }
  return "read";
}

function config(argv: Argv, i: number): Effect {
  if (/^(?:--local|--global|--system)$/.test(argv[i])) i++;
  const arg = argv[i];
  const n = argv.length - i;
  if (n === 1 && /^(?:-l|--list|list)$/.test(arg)) return "read";
  if (n === 2 && /^(?:--get|--get-all|get)$/.test(arg) && KEY.test(argv[i + 1])) return "read";
  if (/^(?:set|unset|--add|--replace-all|--unset|--unset-all|--remove-section|--rename-section)$/.test(arg)) return "write";
  if (!KEY.test(arg)) return "unknown";
  return n === 1 ? "read" : n === 2 ? "write" : "unknown";
}

// VS Code (MIT) efda38e70c05a91a89e6d8261990aa2463b935bd,
// defaultAutoApproveRules.ts and gitAutoApproveRules.ts. Narrow shapes only;
// the existing negative port in ../shell/auto-approve-rules applies separately.
function git(argv: Argv): Effect {
  let i = 1;
  const noPager = argv[i] === "--no-pager";
  if (noPager) i++;
  if (argv[i] === "-C" && argv[i + 1] && PATH.test(argv[i + 1])) i += 2;
  if (!noPager && argv[i] === "--no-pager") i++;
  const verb = argv[i++];
  const arg = argv[i];
  const n = argv.length - i;
  switch (verb) {
    case "status":
      if (!n || (n === 1 && /^(?:-s|-sb|-b|--branch|--short|--porcelain)$/.test(arg))) return "read";
      if (n === 2 && arg === "--short" && argv[i + 1] === "--branch") return "read";
      return n === 2 && arg === "--branch" && argv[i + 1] === "--short" ? "read" : "unknown";
    case "branch":
      if (!n || (n === 1 && /^(?:--show-current|--list|-a|-r|-vv?)$/.test(arg))) return "read";
      if (n === 2 && arg === "--list" && REF.test(argv[i + 1])) return "read";
      if (/^(?:-D|-d|--delete)$/.test(arg)) return "destructive";
      if (/^(?:-m|-M|--move|-c|-C|--copy)$/.test(arg)) return "write";
      return REF.test(arg) && (n === 1 || (n === 2 && REF.test(argv[i + 1]))) ? "write" : "unknown";
    case "rev-parse":
      if (n === 1 && (REF.test(arg) || /^(?:--show-toplevel|--show-prefix|--git-dir|--is-inside-work-tree)$/.test(arg))) return "read";
      return n === 2 && /^(?:--verify|--abbrev-ref|--short)$/.test(arg) && REF.test(argv[i + 1]) ? "read" : "unknown";
    case "log": case "diff": case "show": return history(argv, i, verb);
    case "config": return config(argv, i);
    case "remote":
      if (!n || (n === 1 && (arg === "-v" || arg === "--verbose"))) return "read";
      if (n === 2 && arg === "get-url" && NAME.test(argv[i + 1])) return "read";
      return /^(?:add|remove|rename|set-url)$/.test(arg) ? "write" : "unknown";
    case "ls-files":
      if (arg === "--") i++;
      for (; i < argv.length; i++) if (!relativePath(argv[i])) return "unknown";
      return "read";
    case "ls-remote":
      while (/^(?:--heads|--tags|--refs|--symref)$/.test(argv[i])) i++;
      if (i < argv.length && !NAME.test(argv[i++])) return "unknown";
      for (; i < argv.length; i++) if (!REF.test(argv[i])) return "unknown";
      return "network";
    case "add": case "commit": case "push": return "write";
    case "checkout": case "switch": return "state";
    case "reset":
      for (; i < argv.length && argv[i] !== "--"; i++) if (argv[i] === "--hard") return "destructive";
      return "state";
    default: return "unknown";
  }
}

// Local rules: Smart Approve (MIT) 294845efc6ebbcf8f5c5ccbcb2f4e9dd40e24d52,
// src/testing/workflow-replay.ts A–C and src/approval/command-form.ts.
// Only encoded slashes are accepted as escapes. Never decode or expand placeholders.
const PAGE = /^(?:[1-9]\d?|100)$/;
const SEGMENTS = /^(?!\.{1,2}(?:%2f|$))[\w.-]+(?:%2f(?!\.{1,2}(?:%2f|$))[\w.-]+)*$/i;

export function hasGitlabHost(argv: Argv): boolean {
  const host = argv[3];
  return argv[2] === "--hostname" && !!host && host.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host);
}

function collection(route: string, query: string): boolean {
  if (!/^(?:repository\/(?:tree|tags)|merge_requests|jobs|pipelines|pipelines\/[1-9]\d*\/jobs)$/.test(route)) return false;
  const seen = new Set<string>();
  for (const pair of query.split("&")) {
    const eq = pair.indexOf("=");
    if (eq < 1) return false;
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (seen.has(key)) return false;
    seen.add(key);
    if (key === "per_page" && PAGE.test(value)) continue;
    if (key === "ref" && (route === "repository/tree" || route === "pipelines") && SEGMENTS.test(value)) continue;
    if (key === "path" && route === "repository/tree" && SEGMENTS.test(value)) continue;
    if (key === "state" && route === "merge_requests" && /^(?:opened|closed|merged|all)$/.test(value)) continue;
    return false;
  }
  return seen.has("per_page");
}

function projectRead(endpoint: string): boolean {
  const match = /^projects\/([^/?]+)\/([^?]+)(?:\?(.+))?$/.exec(endpoint);
  if (!match) return false;
  const [, project, route, query] = match;
  if (!/^[1-9]\d*$/.test(project) && !(/%2f/i.test(project) && SEGMENTS.test(project))) return false;
  if (!query) return /^(?:merge_requests|pipelines|jobs)\/[1-9]\d*$/.test(route);
  const file = /^repository\/files\/([^/]+)(?:\/raw)?$/.exec(route);
  if (file) return SEGMENTS.test(file[1]) && query.startsWith("ref=") && SEGMENTS.test(query.slice(4));
  return collection(route, query);
}

function api(argv: Argv, i: number): Effect {
  let method = "GET";
  if (argv[i] === "-X" || argv[i] === "--method") {
    method = argv[i + 1];
    i += 2;
  }
  if (argv.length !== i + 1 || !argv[i].startsWith("projects/")) return "unknown";
  if (method === "DELETE") return "destructive";
  if (/^(?:POST|PUT|PATCH)$/.test(method)) return "write";
  return method === "GET" && projectRead(argv[i]) ? "network" : "unknown";
}

function mergeRequest(argv: Argv): Effect {
  const action = argv[2];
  if (/^(?:create|merge|close|reopen|update|approve)$/.test(action)) return "write";
  let i = 3;
  if (action === "view") {
    if (/^[1-9]\d*$/.test(argv[i])) i++;
  } else if (action === "list") {
    if (argv[i] === "--per-page" && PAGE.test(argv[i + 1])) i += 2;
  } else return "unknown";
  if (argv[i] === "--output" && argv[i + 1] === "json") i += 2;
  return i === argv.length ? "network" : "unknown";
}

/** Only repository commands reach this classifier. A named remote is not a verified origin. */
export function classifyRepository(argv: Argv): Classification {
  if (argv[0] === "git") {
    const effect = git(argv);
    return effect === "network" ? { family: "git", effect, context: "origin" } : { family: "git", effect };
  }
  if (argv[1] === "api" && hasGitlabHost(argv)) return { family: "gitlab", effect: api(argv, 4) };
  if (argv[1] === "api") return { family: "gitlab", effect: api(argv, 2), context: "origin" };
  if (argv[1] === "mr") return { family: "gitlab", effect: mergeRequest(argv), context: "origin" };
  return { family: "gitlab", effect: "unknown" };
}
