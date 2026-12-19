import { classifyOperation } from "./catalog";
import type { Classification, Operation } from "./model";

type Inspect = (node: Operation) => Classification;

function plain(node: Operation): boolean {
  return !node.issue && !node.redirects?.length && !node.substitutions && !node.resolvedWords;
}

function readUnit(node: Operation, inspect: Inspect): boolean {
  if (!plain(node)) return false;
  if (node.kind === "pipeline") {
    return node.operators?.every(op => op === "|") === true && node.children.every((stage, i) => {
      if (!i) return readUnit(stage, inspect);
      if (!plain(stage) || stage.kind !== "command") return false;
      const info = inspect(stage);
      return info.effect === "filter" && !info.restricted;
    });
  }
  if (node.kind !== "command" || !node.argv || node.children.length) return false;
  const info = inspect(node);
  if (info.context || info.restricted || (info.effect !== "metadata" && info.effect !== "read")) return false;
  return !(node.argv[0] === "ls" && node.argv.length > 1 && !node.argv.at(-1)?.startsWith("-"));
}

function repositoryPath(node: Operation): string | undefined {
  const body = node.kind === "ssh" ? node.children[0] : node;
  const words = (body.kind === "pipeline" ? body.children[0] : body).argv;
  if (words?.[0] !== "git") return;
  const i = words[1] === "--no-pager" ? 2 : 1;
  return words[i] === "-C" ? words[i + 1] : undefined;
}

function sameContext(a: Operation, b: Operation): boolean {
  if (repositoryPath(a) !== repositoryPath(b)) return false;
  if (a.kind !== "ssh" || b.kind !== "ssh") return a.kind !== "ssh" && b.kind !== "ssh";
  const x = a.argv, y = b.argv;
  if (!x || !y || x.length !== y.length) return false;
  for (let i = 0; i < x.length - 1; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** Adjacent syntactic candidates only. Never combine permissions or reorder a call. */
export function readGroups(root: Operation, inspect: Inspect = classifyOperation): readonly (readonly Operation[])[] {
  const groups: Operation[][] = [];
  function visit(node: Operation): void {
    if (!plain(node)) return;
    if (node.kind === "ssh" && node.children.length === 1) {
      visit(node.children[0]);
      return;
    }
    if (node.kind !== "list") return;
    let previous: Operation | undefined;
    let group: Operation[] | undefined;
    for (const child of node.children) {
      const name = (child.argv ?? child.partialArgv)?.[0];
      if (name && /^(?:set|shopt|source|\.|eval|trap|alias)$/.test(name)) break;
      const ssh = child.kind === "ssh";
      if (ssh) visit(child);
      const eligible = ssh ? plain(child) && child.children.length === 1 && readUnit(child.children[0], inspect)
        : readUnit(child, inspect);
      if (eligible && previous && sameContext(previous, child)) {
        if (!group) {
          group = [previous];
          groups.push(group);
        }
        group.push(child);
      } else group = undefined;
      previous = eligible ? child : undefined;
    }
  }
  visit(root);
  return groups;
}
