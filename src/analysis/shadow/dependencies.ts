import type { Operation } from "./model";

export type Dependency = "pipe" | "combined" | "redirected" | "success" | "failure" | "order" | "background"
  | "state" | "substitution" | "remote";

/** Count syntax edges, not actual bytes read. A redirect can override the pipe's
 * default descriptors. Do not infer an intact data flow through such a boundary. */
function link(left: Operation, right: Operation, operator: string): Dependency {
  switch (operator) {
    case "&&": return "success";
    case "||": return "failure";
    case "&": return "background";
    case "|": case "|&": {
      const output = left.redirects?.some(r => /^(?:1?>|&>|1<)/.test(r.operator) ||
        (r.operator.endsWith("&") && r.target === "1-"));
      const input = right.redirects?.some(r => /^(?:0?<|0>)/.test(r.operator) ||
        (r.operator.endsWith("&") && r.target === "0-"));
      if (output || input) return "redirected";
      return operator === "|" ? "pipe" : "combined";
    }
    default: return "order";
  }
}

const shellState = new Set(["cd", "pushd", "popd", "export", "unset", "set", "alias", "unalias", "source", ".", "umask", "read"]);

/** Walk once. State changes can affect later siblings even when earlier steps
 * were conditional. Never propagate changes out of a pipe, substitution or SSH. */
export function walkOperations(
  root: Operation,
  visit: (node: Operation, piped: boolean) => void,
  edge: (kind: Dependency) => void,
): void {
  function walk(node: Operation, piped: boolean): boolean {
    visit(node, piped);
    const sequence = node.kind === "list" || node.kind === "conditional";
    let changed = false;
    for (let i = 0; i < (node.substitutions ?? 0); i++) edge("substitution");
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      if (node.kind === "ssh") edge("remote");
      if (sequence && changed) edge("state");
      const operator = i && node.operators?.[i - 1];
      const dependency = operator && link(node.children[i - 1], child, operator);
      if (dependency) edge(dependency);
      const writesState = walk(child, dependency === "pipe" || dependency === "combined");
      if (sequence && writesState && node.operators?.[i] !== "&") changed = true;
    }
    const name = (node.argv ?? node.partialArgv)?.[0];
    return changed || !!node.assignment || (node.kind === "command" && !!name && shellState.has(name));
  }
  walk(root, false);
}
