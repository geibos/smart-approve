import { createHash } from "node:crypto";
import { forEachChild, type ParsedScript, type SyntaxNode } from "unbash";
import { userTurn } from "../models/context";
import type { ExtensionCtx } from "../types";

// A matching launcher is evidence for review, not a statement about script
// contents or authorization. Keep arguments and output names out of history.
function launcher(words: string[]): string[] | undefined {
  let i = 0;
  if (words[i] === "systemd-run") {
    if (words[++i] !== "--user") return;
    i++;
    while (i < words.length) {
      if (["--wait", "--collect", "--pipe", "--quiet", "--scope", '--working-directory="$PWD"'].includes(words[i])) {
        i++;
      } else if (words[i] === "-p" && /^(?:MemoryMax|MemorySwapMax|Nice|CPUQuota|RuntimeMaxSec|LimitCORE)=\d+[a-zA-Z%]*$/.test(words[i + 1])) {
        i += 2;
      } else break;
    }
  }
  if (words[i] === "taskset") {
    if (words[i + 1] !== "-c" || !/^\d+(?:[,-]\d+)*$/.test(words[i + 2])) return;
    i += 3;
  }
  if (!/^python3?$/.test(words[i++])) return;
  if (words[i] === "-u") i++;
  if (!/^[\w][\w.-]*\.py$/.test(words[i])) return;
  return words.slice(0, i + 1).map(word => word.startsWith("RuntimeMaxSec=") ? "RuntimeMaxSec" : word);
}

/** Recognize a single Python launcher and its report sink, including a shell
 * function called from a parameter loop. No expansion or shell execution. */
export function benchmarkShape(script: ParsedScript): string | undefined {
  let directory: string | undefined, prefix: string[] | undefined;
  let report = false, valid = true, remaining = 2048;
  let wrapped = false, invoked = false, noclobber = false;
  const flags = new Set<string>();
  // A cd in an unrelated subshell, function or pipeline does not set the launch directory.
  const direct = new Set(script.commands.flatMap(statement => {
    const node = statement.command;
    if (statement.background) return [];
    return node.type === "AndOr" ? [node.commands[0]] : [node];
  }));
  function visit(n: SyntaxNode, depth: number, parent?: SyntaxNode, inFunction = false, piped = false): void {
    if (!valid) return;
    if (--remaining < 0 || depth > 40) { valid = false; return; }
    switch (n.type) {
      case "CommandExpansion": case "ProcessSubstitution": case "ArithmeticExpansion":
      case "HereString": case "HereDoc": case "Subshell": case "While":
        valid = false;
        return;
      case "Redirect":
        if (!noclobber || parent?.type !== "Command" || parent.redirects.length !== 1 ||
            !["python", "python3", "systemd-run", "taskset", "run"].includes(parent.name?.text ?? "") ||
            n.operator !== ">" || n.descriptor || !/^[\w][\w.-]*\.jsonl$/.test(n.target?.text ?? "")) valid = false;
        else report = true;
        break;
      case "Function":
        if (n.name.text !== "run" || depth !== 2 || wrapped || prefix) valid = false;
        wrapped = true;
        break;
      case "Pipeline": {
        const [producer, sink] = n.commands;
        if (n.commands.length !== 2 || n.operators[0] !== "|" || n.prefixes.length ||
            sink.type !== "Command" || sink.name?.text !== "tee") {
          // A plain tail | cut after an error is not the benchmark output.
          if (producer.type !== "Command" || producer.name?.text !== "tail" ||
              sink?.type !== "Command" || sink.name?.text !== "cut" || n.commands.length !== 2) valid = false;
          break;
        }
        visit(producer, depth + 1, n, inFunction, true);
        visit(sink, depth + 1, n, inFunction, false);
        return;
      }
      case "Statement":
        if (n.background) valid = false;
        break;
      case "Command": {
        const exe = n.name?.text;
        if (!exe && /^[a-z][a-z0-9_]*=\d+$/.test(n.prefix[0]?.type === "Assignment" ? n.prefix[0].text : "") &&
            n.prefix.length === 1 && !n.suffix.length) break;
        if (n.prefix.length || !exe || n.args.length > 64) { valid = false; return; }
        if (exe === "cd") {
          const path = n.args[0]?.text;
          if (!direct.has(n) || directory || prefix || n.args.length !== 1 ||
              !/^(?:~?\/)?[\w][\w.-]*(?:\/[\w][\w.-]*)*$/.test(path)) valid = false;
          directory = path;
        } else if (exe === "set") {
          noclobber = direct.has(n) && n.args.length === 1 && n.args[0].text === "-C";
        } else if (exe === "tee") {
          if (parent?.type !== "Pipeline" || parent.commands[1] !== n || n.args.length !== 1 ||
              !/^(?:[\w][\w.-]*\.jsonl|"[\w.-]*\$\w+\.jsonl")$/.test(n.args[0].text)) valid = false;
        } else if (["systemd-run", "taskset", "python3", "python", "run"].includes(exe)) {
          const words = [exe, ...n.args.map(w => w.text)];
          let start = 1;
          if (exe === "run") {
            if (!wrapped || !prefix || inFunction) { valid = false; return; }
            invoked = true;
          } else {
            if (prefix || !directory || wrapped !== inFunction) { valid = false; return; }
            prefix = launcher(words);
            if (!prefix) { valid = false; return; }
            start = prefix.length;
          }
          report ||= piped;
          for (const arg of words.slice(start)) {
            if (/^--?[a-zA-Z][\w-]*$/.test(arg)) flags.add(arg);
            else if (!/^(?:[\w][\w.-]*|"\$(?:@|\w+)")$/.test(arg)) valid = false;
          }
        } else if (!["umask", "local", "echo", "tail", "cut", "continue", "exit", "true", ":"].includes(exe)) {
          valid = false;
        }
        break;
      }
    }
    forEachChild(n, child => visit(child, depth + 1, n, inFunction || n.type === "Function", piped));
  }
  visit(script, 0);
  if (valid && report && directory && prefix && (!wrapped || invoked)) {
    return createHash("sha256").update(JSON.stringify([directory, prefix, [...flags].sort()])).digest("hex");
  }
}

interface Prior { key: string; unchanged: () => boolean }
const confirmed = new WeakMap<object, Prior>();

/** One last human confirmation per session lifetime. Never create a grant,
 * transfer evidence between user turns, or count a model allow as consent. */
export function benchmarkReview(
  owner: object, ctx: ExtensionCtx, sessionId: string, cwd: string, identity: string, unchanged: () => boolean,
): { repeat: boolean; current(): boolean; finish(allowed: boolean): void } | undefined {
  const turn = userTurn(ctx);
  if (!turn) return;
  const key = createHash("sha256").update(JSON.stringify([sessionId, turn, cwd, identity])).digest("hex");
  const prior = confirmed.get(owner);
  return {
    repeat: prior?.key === key && prior.unchanged(),
    current: () => turn === userTurn(ctx) && confirmed.get(owner)?.key === key && unchanged(),
    finish(allowed: boolean): void {
      if (!allowed) confirmed.delete(owner);
      else if (turn === userTurn(ctx)) confirmed.set(owner, { key, unchanged });
    },
  };
}
