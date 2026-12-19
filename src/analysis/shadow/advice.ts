import { classifyOperation } from "./catalog";
import type { Operation } from "./model";

function eligible(stage: Operation): boolean {
  if (stage.kind !== "command" || stage.issue || !stage.argv || stage.redirects || stage.children.length) return false;
  const info = classifyOperation(stage);
  return info.effect === "filter" && !info.restricted;
}

/** Shorten only terminal stdin filters. Keep producers, boundaries, options and
 * other commands verbatim. Never splice spans from an SSH body into local input. */
export function compactAdvice(source: string, root: Operation): string | undefined {
  if (root.issue || (root.kind !== "pipeline" && root.kind !== "list")) return;
  let start = 0;
  let result = "[Advice only: literal grep patterns omitted]\n";
  for (const pipeline of root.kind === "list" ? root.children : [root]) {
    if (pipeline.kind !== "pipeline" || pipeline.issue || pipeline.operators?.some(op => op !== "|")) continue;
    const [producer, ...stages] = pipeline.children;
    if (producer.issue || producer.redirects || (producer.kind !== "command" && producer.kind !== "ssh")) continue;
    if (!stages.every(eligible)) continue;
    for (const stage of stages) {
      if (stage.argv?.[0] !== "grep" || stage.end - stage.start < 32) continue;
      const options = stage.argv.slice(1, -1);
      if (options.some((arg, i) => !/^-[inEvFowxcq]+$/.test(arg) &&
        !(i === options.length - 1 && (arg === "--" || /^-[inEvFowxcq]*e$/.test(arg))))) continue;
      result += source.slice(start, stage.start) + ["grep", ...options, "[pattern omitted]"].join(" ");
      start = stage.end;
    }
  }
  if (!start) return;
  result += source.slice(start);
  return result.length < source.length ? result : undefined;
}
