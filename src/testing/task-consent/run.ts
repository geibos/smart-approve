/**
 * Run from a checkout with `bun src/testing/task-consent/run.ts`.
 * The first five controls use the real Bash gate and a fixed low/allow reviewer.
 * The reference uses labeled user events, not text inference. Never compare it
 * to live model performance or treat a recorded delegation as an executed task.
 */
import { runTask, score } from "./benchmark";
import { journeys, matrix, stress } from "./fixtures";
import { gateControl } from "./gate";
import { reference } from "./reference";

const engines = {
  interactive: gateControl("interactive"),
  once: gateControl("once"),
  scope: gateControl("scope"),
  remember: gateControl("remember"),
  optimistic: gateControl("optimistic"),
  reference,
};

const output = [];
for (const [engine, create] of Object.entries(engines)) {
  for (const [suite, tasks] of Object.entries({ matrix, journeys, stress })) {
    const rows = [];
    for (const task of tasks) rows.push(await runTask(task, create));
    output.push({ engine, suite, totals: score(rows), rows });
  }
}
console.log(JSON.stringify(output, null, 2));
