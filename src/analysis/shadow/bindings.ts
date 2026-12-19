import type { Operation } from "./model";
import { hasSshPayload } from "./tree";

// Only model commands with known operand roles. Never peel wrappers, treat a
// shell program as an operand, or assume an unknown builtin leaves state intact.
function dataCommand(words: readonly (string | undefined)[]): boolean {
  switch (words[0]) {
    case "git": case "glab": case "journalctl": case "ls": case "pwd": case "echo":
    case "cat": case "head": case "tail": case "wc": case "sort": case "uniq":
    case "rm": case "rmdir": case "unlink": case "cp": case "mv": case "mkdir": case "touch":
      return true;
    case "docker": return words[1] === "ps" || words[1] === "logs";
    case "kubectl": return words[1] === "get";
    default: return false;
  }
}

function mapChildren(node: Operation, visit: (child: Operation) => Operation): Operation {
  let children: Operation[] | undefined;
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    const next = visit(child);
    if (next !== child) (children ??= node.children.slice())[i] = next;
  }
  return children ? { ...node, children } : node;
}

/** Derive operand evidence from a bounded parseOperations tree. The original
 * syntax, including the issue and holes, is still authoritative for uncertainty. */
export function resolveBindings(root: Operation): Operation {
  // Bound the aggregate cost to downstream consumers even when a long value
  // occurs in many positions or across multiple shell bodies.
  let remaining = 32_768;

  function fill(node: Operation, values: ReadonlyMap<string, string>): Operation {
    const { partialArgv: words, scalarRefs: refs } = node;
    if (!refs || !words?.[0] || node.argv || node.redirects || node.substitutions) return node;
    if (node.kind === "ssh") {
      // The original parser must already have found a literal remote body.
      if (node.issue !== "target" || !node.children.length || refs.length !== 1 || refs[0].index !== words.length - 2) return node;
    } else if (node.issue !== "dynamic" || (words[0] !== "cd" && !dataCommand(words))) return node;

    let cost = 0;
    for (const ref of refs) {
      const value = values.get(ref.name);
      if (value === undefined) return node;
      cost += value.length + 1;
      if (cost > remaining) return node;
    }
    const argv = words.slice();
    for (const ref of refs) argv[ref.index] = values.get(ref.name);
    if (!argv.every((word): word is string => word !== undefined)) return node;
    if (node.kind === "ssh" && !hasSshPayload(argv)) return node;
    remaining -= cost;
    return { ...node, argv, resolvedWords: refs.length };
  }

  function body(start: Operation): Operation {
    let values: Map<string, string> | undefined;
    let active = true;

    function visit(node: Operation): Operation {
      if (node.kind === "ssh") {
        const transport = active && values ? fill(node, values) : node;
        active = false;
        return mapChildren(transport, body);
      }
      if (node.kind === "list" || node.kind === "conditional") {
        // Inside an && chain every preceding step must have succeeded to
        // reach the next one. No such guarantee survives a join or a fork.
        if (node.issue || node.operators?.includes("||")) active = false;
        const result = mapChildren(node, visit);
        if (node.kind === "conditional") active = false;
        return result;
      }
      if (node.kind !== "command" || node.children.length || node.redirects) {
        active = false;
        return node;
      }
      if (!active) return node;
      if (node.scalar) {
        const { name, value } = node.scalar;
        values ??= new Map();
        if (values.size >= 64 || values.has(name)) active = false;
        else values.set(name, value);
        return node;
      }
      const result = values ? fill(node, values) : node;
      if (!result.argv || !dataCommand(result.argv) || (node.issue && !result.resolvedWords)) active = false;
      return result;
    }

    return visit(start);
  }

  return body(root);
}
