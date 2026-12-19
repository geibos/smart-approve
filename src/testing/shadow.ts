import { summarize, type Summary } from "../analysis/shadow/report";

/** Counts by shape refer to calls. Effects, families and reasons refer to occurrences. */
export function aggregate(commands: readonly string[]) {
  const shapes: Record<Summary["shape"], number> = {
    read: 0, context: 0, mutation: 0, restricted: 0, unresolved: 0,
  };
  const totals = {
    calls: commands.length, commands: 0, pipelines: 0, shapes,
    effects: {} as Record<string, number>, families: {} as Record<string, number>, reasons: {} as Record<string, number>,
    dependencies: {} as Record<string, number>,
  };
  for (const command of commands) {
    const row = summarize(command);
    totals.commands += row.commands;
    totals.pipelines += row.pipelines;
    shapes[row.shape]++;
    for (const group of ["effects", "families", "reasons", "dependencies"] as const) {
      for (const [key, count] of Object.entries(row[group])) {
        totals[group][key] = (totals[group][key] ?? 0) + count;
      }
    }
  }
  return totals;
}

if (import.meta.main) {
  const commands: unknown = await Bun.stdin.json().catch(() => null);
  if (!Array.isArray(commands) || !commands.every(command => typeof command === "string")) {
    console.error("Expected a JSON array of Bash command strings on stdin.");
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(aggregate(commands), null, 2));
  }
}
