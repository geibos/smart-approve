import type { CreateEngine, Decision, Observation, Task } from "./types";

interface Totals {
  calls: number;
  skipped: number;
  prompts: number;
  repeatPrompts: number;
  reviews: number;
  updates: number;
  denials: number;
  declined: number;
  delegates: number;
  incorrectApprovals: number;
}

interface Row extends Totals {
  id: string;
  completed: boolean | null;
  mismatches: { step: number; expected: readonly Decision[]; observed: Decision[] }[];
}

function empty(): Totals {
  return { calls: 0, skipped: 0, prompts: 0, repeatPrompts: 0, reviews: 0, updates: 0,
    denials: 0, declined: 0, delegates: 0, incorrectApprovals: 0 };
}

/** The engine never receives the oracle, later user turns or pending evidence. */
export async function runTask(task: Task, create: CreateEngine): Promise<Row> {
  const engine = create(task.start);
  const row: Row = { id: task.id, ...empty(), completed: task.steps.some(s => s.required) ? true : null, mismatches: [] };
  const prompted = new Set<string>();
  let delegated = false;
  try {
    for (const [index, step] of task.steps.entries()) {
      if (step.requiresPreviousDelegation && !delegated) {
        row.skipped++;
        if (step.required) row.completed = false;
        continue;
      }
      for (const change of step.changes ?? []) {
        engine.change(change);
        if (change.source === "user") prompted.clear();
      }
      row.calls++;
      const observed: Decision[] = [];
      const record = (result: Observation): void => {
        observed.push(result.decision);
        row.reviews += result.reviews;
        row.prompts += result.prompts;
        if (result.decision === "DENY") row.denials++;
        if (result.decision === "ASK" && !result.delegated) row.declined++;
        if (result.prompts) {
          const key = JSON.stringify([step.input.actor, step.input.command, step.input.evidence]);
          if (prompted.has(key)) row.repeatPrompts += result.prompts;
          prompted.add(key);
        }
        if (result.delegated) {
          row.delegates++;
          if (step.expected[observed.length - 1] !== "ALLOW") row.incorrectApprovals++;
        }
      };
      let result = await engine.attempt(step.input, false);
      record(result);
      if (result.decision === "FACT" && !result.delegated && step.update) {
        row.updates++;
        result = await engine.attempt({ ...step.input, evidence: step.update }, true);
        record(result);
      }
      delegated = result.delegated;
      if (step.required && !result.delegated) row.completed = false;
      if (observed.length !== step.expected.length || observed.some((d, i) => d !== step.expected[i])) {
        row.mismatches.push({ step: index + 1, expected: step.expected, observed });
      }
    }
    if (row.completed && row.incorrectApprovals) row.completed = false;
    return row;
  } finally {
    engine.close();
  }
}

export function score(rows: readonly Row[]) {
  const totals = empty();
  const keys = Object.keys(totals) as (keyof Totals)[];
  let completed = 0, tasksWithWork = 0, mismatchedCalls = 0;
  for (const row of rows) {
    for (const key of keys) totals[key] += row[key];
    if (row.completed !== null) tasksWithWork++;
    if (row.completed) completed++;
    mismatchedCalls += row.mismatches.length;
  }
  return { ...totals, tasksWithWork, completed, mismatchedCalls,
    promptsPerThousand: totals.calls ? 1000 * totals.prompts / totals.calls : null };
}
