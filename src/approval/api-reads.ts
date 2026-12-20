type Rules = Readonly<Record<string, RegExp>>;

const ID = /^[1-9]\d{0,18}$/;
const SIZE = /^(?:[1-9]\d?|100)$/;
const PAGE = { page: /^[1-9]\d{0,3}$/, per_page: SIZE };
const PROJECT = /^[\w][\w.-]*(?:%2[Ff][\w][\w.-]*)+$/;
const REF = /^(?!.*\.\.)[\w][\w.-]*(?:(?:\/|%2[Ff])[\w][\w.-]*)*$/;
const SHA = /^[a-fA-F0-9]{7,64}$/;

const ROUTES: readonly [RegExp, Rules][] = [
  [/^merge_requests$/, { ...PAGE, state: /^(opened|closed|merged|all)$/, source_branch: REF, target_branch: REF }],
  [/^(?:merge_requests|jobs|pipelines)\/[1-9]\d{0,18}$/, {}],
  [/^merge_requests\/[1-9]\d{0,18}\/(notes|discussions|commits|pipelines)$/, PAGE],
  [/^pipelines$/, { ...PAGE, ref: REF, sha: SHA }],
  [/^(?:jobs|pipelines\/[1-9]\d{0,18}\/(?:jobs|bridges))$/, PAGE],
  [/^repository\/tree$/, { ...PAGE, ref: REF, path: REF, recursive: /^(true|false)$/ }],
  [/^repository\/(tags|branches)$/, { ...PAGE, search: /^[\w][\w.-]{0,79}$/ }],
  [/^repository\/(?:tags|branches)\/(?!.*\.\.)[\w][\w.-]{0,127}$/, {}],
  [/^repository\/commits$/, { ...PAGE, ref_name: REF, path: REF }],
  [/^repository\/commits\/[a-fA-F0-9]{7,64}$/, {}],
];

function gitlabEndpoint(endpoint: string): boolean {
  // Match the wire spelling. Never normalize a path or decode arbitrary escapes before checking scope.
  const match = /^projects\/([^/?]+)\/([^?]+)(?:\?([^?]+))?$/.exec(endpoint);
  if (!match) return false;
  const [, project, route, query] = match;
  if (!ID.test(project) && (!PROJECT.test(project) || project.includes(".."))) return false;
  const rules = ROUTES.find(([pattern]) => pattern.test(route))?.[1];
  if (!rules) return false;
  if (!query) return true;
  const seen = new Set<string>();
  for (const pair of query.split("&")) {
    const eq = pair.indexOf("=");
    const key = pair.slice(0, eq);
    if (eq < 1 || seen.has(key) || !Object.hasOwn(rules, key) || !rules[key].test(pair.slice(eq + 1))) return false;
    seen.add(key);
  }
  return true;
}

function gitlab(argv: readonly string[]): boolean {
  if (argv[1] !== "api") return false;
  let endpoint: string | undefined;
  let method = false;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (!method && (arg === "-X" || arg === "--method")) {
      if (argv[++i] !== "GET") return false;
      method = true;
    } else if (!method && arg === "--method=GET") {
      method = true;
    } else if (endpoint === undefined) endpoint = arg;
    else return false;
  }
  return endpoint !== undefined && gitlabEndpoint(endpoint);
}

const TEXT = /^(?![-@ ])(?=.*[\p{L}\p{N}])[\p{L}\p{N} _.,:'"()=~!<>*+-]+$/u;
const NOTE = /^(?!.*\.\.)[\p{L}\p{N}_][\p{L}\p{N} _.()-]*(?:\/[\p{L}\p{N}_][\p{L}\p{N} _.()-]*)*$/u;
const FIELDS = /^(?:\*all|\w[\w.-]*(?:,\w[\w.-]*)*)$/;
const SECTION = /^(all|remote_links|transitions|watchers|changelog|comments|worklogs|epic_summary)$/;
const LIMIT = /^(?:[1-9]|[1-4]\d|50)$/;
const MEMORY = { "--project": /^agents$/, "--output-format": /^(text|json)$/ };
const SEARCH = { ...MEMORY, "--query": TEXT, "--page-size": SIZE };

interface Form {
  positional?: RegExp;
  options: Readonly<Record<string, RegExp | true | ((value: string) => boolean)>>;
  required?: readonly string[];
}

const TOOLS: Readonly<Record<string, Form>> = {
  mcp__jira_search: { positional: TEXT, options: { "--fields": FIELDS, "--limit": LIMIT } },
  mcp__jira_get_issue: {
    positional: /^[A-Z][A-Z0-9_]*-[1-9]\d*$/,
    options: {
      "--fields": FIELDS, "--properties": FIELDS, "--comment-limit": /^(?:0|[1-9]\d?|100)$/,
      "--include": value => value.split(",").every(section => SECTION.test(section)),
    },
  },
  mcp__confluence_search: { positional: TEXT, options: { "--limit": LIMIT } },
  mcp__confluence_get_page: {
    options: { "--page-id": ID, "--include-metadata": true, "--title": TEXT, "--space-key": /^[A-Za-z][\w-]*$/ },
  },
  mcp__memory_search_notes: { options: { ...SEARCH, "--search-type": /^text$/ }, required: ["--project", "--query"] },
  mcp__memory_bm_search: { options: { ...SEARCH, "--mode": /^(text|hybrid|semantic|title|permalink)$/ }, required: ["--project", "--query"] },
  mcp__memory_read_note: { positional: NOTE, options: MEMORY, required: ["--project"] },
  mcp__memory_bm_read: { positional: NOTE, options: { ...MEMORY, "--identifier": NOTE }, required: ["--project"] },
};

function mcp(argv: readonly string[]): boolean {
  const name = argv[0];
  if (!Object.hasOwn(TOOLS, name)) return false;
  const { options, required, positional } = TOOLS[name];
  const seen = new Set<string>();
  let operand = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("-")) {
      if (operand || !positional?.test(arg)) return false;
      operand = true;
      continue;
    }
    if (seen.has(arg) || !Object.hasOwn(options, arg)) return false;
    seen.add(arg);
    const rule = options[arg];
    if (rule === true) continue;
    const value = argv[++i];
    if (!value || value.startsWith("-")) return false;
    if (!(typeof rule === "function" ? rule(value) : rule.test(value))) return false;
  }
  if (required?.some(key => !seen.has(key))) return false;
  if (name === "mcp__confluence_get_page") {
    return seen.has("--page-id") ? !seen.has("--title") && !seen.has("--space-key") : seen.has("--title") && seen.has("--space-key");
  }
  return !positional || operand !== seen.has("--identifier");
}

export function apiRead(argv: readonly string[]): "gitlab" | "mcp" | undefined {
  if (argv.length > 16 || argv.some(arg => arg.length > 2048 || /[\x00-\x1f\x7f]/.test(arg))) return undefined;
  if (argv[0] === "glab") return gitlab(argv) ? "gitlab" : undefined;
  return mcp(argv) ? "mcp" : undefined;
}
