import { summarize, type Summary } from "../analysis/shadow/report";
import { isWorkspaceHints, WorkspaceIndex, type Workspace } from "../analysis/shadow/workspace";

/** Counts by shape refer to calls. Effects, families and reasons refer to occurrences. */
export function aggregate(commands: readonly string[], workspace?: Workspace) {
  const shapes: Record<Summary["shape"], number> = {
    read: 0, context: 0, mutation: 0, restricted: 0, unresolved: 0,
  };
  const totals = {
    calls: commands.length, commands: 0, pipelines: 0, shapes,
    effects: {} as Record<string, number>, families: {} as Record<string, number>, reasons: {} as Record<string, number>,
    dependencies: {} as Record<string, number>,
    locations: {} as Record<string, number>, resolvedWords: 0, groups: 0, groupedReads: 0,
  };
  const index = new WorkspaceIndex(workspace ?? { cwd: "" });
  for (const command of commands) {
    const row = summarize(command, index);
    totals.resolvedWords += row.resolvedWords;
    totals.groups += row.groups;
    totals.groupedReads += row.groupedReads;
    totals.commands += row.commands;
    totals.pipelines += row.pipelines;
    shapes[row.shape]++;
    for (const group of ["effects", "families", "reasons", "dependencies", "locations"] as const) {
      for (const [key, count] of Object.entries(row[group])) {
        totals[group][key] = (totals[group][key] ?? 0) + count;
      }
    }
  }
  return totals;
}

function isWorkspace(value: unknown): value is Workspace {
  return isWorkspaceHints(value) && "cwd" in value && typeof value.cwd === "string";
}

if (import.meta.main) {
  const input: unknown = await Bun.stdin.json().catch(() => null);
  const batch = input && typeof input === "object" && "commands" in input ? input : undefined;
  const commands = batch ? batch.commands : input;
  const workspace = batch && "workspace" in batch ? batch.workspace : undefined;
  if (!Array.isArray(commands) || !commands.every(command => typeof command === "string") ||
      (workspace !== undefined && !isWorkspace(workspace))) {
    console.error("Expected a JSON array of Bash command strings or {commands, workspace} on stdin.");
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(aggregate(commands, workspace), null, 2));
  }
}
