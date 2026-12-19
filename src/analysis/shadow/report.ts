import { classifyOperation } from "./catalog";
import { walkOperations, type Dependency } from "./dependencies";
import type { Effect, Family, Operation } from "./model";
import { parseOperations } from "./tree";

type Shape = "read" | "context" | "mutation" | "restricted" | "unresolved";
type Reason = NonNullable<Operation["issue"]> | "stdin" | "flow" | "remote" | "origin" | "path" | "review" | "redirect";
type Counts<K extends string> = Partial<Record<K, number>>;

/** Only bounded vocabulary and counts may cross the logging boundary. */
export interface Summary {
  readonly shape: Shape;
  readonly commands: number;
  readonly pipelines: number;
  readonly effects: Counts<Effect>;
  readonly families: Counts<Family>;
  readonly reasons: Counts<Reason>;
  readonly dependencies: Counts<Dependency>;
}

function increment<K extends string>(counts: Counts<K>, key: K): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/** Structural classification only. Even a read shape says nothing about authority or intent. */
export function summarize(source: string): Summary {
  const effects: Counts<Effect> = {};
  const families: Counts<Family> = {};
  const reasons: Counts<Reason> = {};
  const dependencies: Counts<Dependency> = {};
  let commands = 0, pipelines = 0;
  let incomplete = false;

  function visit(node: Operation, piped: boolean): void {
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
        const { effect, family, restricted, context } = classifyOperation(node);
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

  walkOperations(parseOperations(source), visit, kind => increment(dependencies, kind));
  const shape: Shape = incomplete || !commands || effects.unknown ? "unresolved"
    : effects.write || effects.state || effects.destructive ? "mutation"
    : effects.execute || effects.privilege || reasons.review ? "restricted"
    : effects.network || reasons.stdin || reasons.flow || reasons.path || families.kubernetes || families.docker || families.journal || families.git
      ? "context" : "read";
  return { shape, commands, pipelines, effects, families, reasons, dependencies };
}
