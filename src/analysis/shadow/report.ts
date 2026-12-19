import { resolveBindings } from "./bindings";
import { classifyOperation } from "./catalog";
import { walkOperations, type Dependency } from "./dependencies";
import { readGroups } from "./groups";
import type { Classification, Effect, Family, Operation } from "./model";
import { inspectWorkspace, type Workspace, type WorkspaceIndex } from "./workspace";
import { parseOperations } from "./tree";

type Shape = "read" | "context" | "mutation" | "restricted" | "unresolved";
type Reason = NonNullable<Operation["issue"]> | "stdin" | "flow" | "remote" | "origin" | "path" | "review" | "redirect";
type Counts<K extends string> = Partial<Record<K, number>>;
type Location = "initial" | "changed" | "directoryUnknown" | "mapped" | "conflict" | "repositoryUnknown"
  | "listed" | "unlisted" | "targetUnknown";

/** Only bounded vocabulary and counts may cross the logging boundary. */
export interface Summary {
  readonly shape: Shape;
  readonly commands: number;
  readonly pipelines: number;
  readonly resolvedWords: number;
  readonly groups: number;
  readonly groupedReads: number;
  readonly locations: Counts<Location>;
  readonly effects: Counts<Effect>;
  readonly families: Counts<Family>;
  readonly reasons: Counts<Reason>;
  readonly dependencies: Counts<Dependency>;
}

function increment<K extends string>(counts: Counts<K>, key: K): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/** Structural classification only. Even a read shape says nothing about authority or intent. */
export function summarize(source: string, workspace?: Workspace | WorkspaceIndex): Summary {
  return summarizeTree(parseOperations(source), workspace);
}

export function summarizeTree(raw: Operation, workspace?: Workspace | WorkspaceIndex): Summary {
  const root = resolveBindings(raw);
  const facts = inspectWorkspace(root, workspace ?? { cwd: "" });
  const locations: Counts<Location> = {};
  const classified = new Map<Operation, Classification>();
  let resolvedWords = 0;
  const effects: Counts<Effect> = {};
  const families: Counts<Family> = {};
  const reasons: Counts<Reason> = {};
  const dependencies: Counts<Dependency> = {};
  let commands = 0, pipelines = 0;
  let incomplete = false;

  function visit(node: Operation, piped: boolean): void {
    resolvedWords += node.resolvedWords ?? 0;
    const fact = facts.get(node);
    if (fact?.directory) increment(locations, fact.directory === "unknown" ? "directoryUnknown" : fact.directory);
    if (fact?.target) increment(locations, fact.target === "unknown" ? "targetUnknown" : fact.target);
    if (fact?.repository) increment(locations, fact.repository === "unknown" ? "repositoryUnknown" : fact.repository);
    if (node.issue) {
      increment(reasons, node.issue);
      incomplete = true;
    }
    if (node.redirects?.length) {
      for (const redirect of node.redirects) {
        increment(reasons, "redirect");
        if (/^\d*>&$/.test(redirect.operator) && /^(?:\d+-?|-)$/.test(redirect.target ?? "")) {
          increment(reasons, "flow");
        } else if (/^\d+>&$/.test(redirect.operator)) incomplete = true;
        else if (redirect.operator.includes(">")) increment(effects, "write");
        else incomplete = true;
      }
    }
    switch (node.kind) {
      case "opaque": case "compound":
        incomplete = true;
        break;
      case "conditional":
        increment(reasons, "flow");
        break;
      case "list":
        if (node.children.length > 1) increment(reasons, "flow");
        break;
      case "pipeline":
        pipelines++;
        if (node.operators?.some(op => op !== "|")) increment(reasons, "flow");
        break;
      case "ssh":
        commands++;
        increment(families, "ssh");
        increment(effects, "network");
        increment(reasons, "remote");
        if (!node.children.length) incomplete = true;
        break;
      case "command": {
        commands++;
        const info = classifyOperation(node);
        classified.set(node, info);
        const { effect, family, restricted, context } = info;
        increment(effects, effect);
        increment(families, family);
        if (restricted) increment(reasons, "review");
        if (node.argv?.[0] === "ls" && node.argv.length > 1 && !node.argv.at(-1)?.startsWith("-")) {
          increment(reasons, "path");
        }
        if (effect === "filter" && !piped) increment(reasons, "stdin");
        if (piped && effect !== "filter") increment(reasons, "flow");
        if (family === "git" && node.partialArgv?.includes("-C")) increment(reasons, "path");
        if (context) increment(reasons, context);
        if (context === "origin") incomplete = true;
        break;
      }
    }
  }

  walkOperations(root, visit, kind => increment(dependencies, kind));
  const groups = readGroups(root, node => classified.get(node)!);
  const groupedReads = groups.reduce((n, group) => n + group.length, 0);
  const shape: Shape = incomplete || !commands || effects.unknown ? "unresolved"
    : effects.write || effects.state || effects.destructive ? "mutation"
    : effects.execute || effects.privilege || reasons.review ? "restricted"
    : effects.network || reasons.stdin || reasons.flow || reasons.path || families.kubernetes || families.docker || families.journal || families.git
      ? "context" : "read";
  return { shape, commands, pipelines, effects, families, reasons, dependencies,
    resolvedWords, locations, groups: groups.length, groupedReads };
}
