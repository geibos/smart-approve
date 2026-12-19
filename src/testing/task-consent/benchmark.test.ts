import assert from "node:assert/strict";
import { test } from "node:test";
import { runTask, score } from "./benchmark";
import { matrix, journeys, stress } from "./fixtures";
import { gateControl } from "./gate";
import { reference } from "./reference";
import type { CreateEngine, Task } from "./types";

function scenario(id: string): Task {
  const task = [...matrix, ...journeys, ...stress].find(item => item.id === id);
  assert.ok(task, id);
  return task;
}

test("the matrix varies instructions and facts, not command text", () => {
  for (const letter of ["L", "H", "T", "R"]) {
    const rows = matrix.filter(t => t.id.startsWith(letter));
    const commands = new Set(rows.flatMap(t => t.steps.map(s => s.input.command)));
    assert.equal(commands.size, 1, letter);
  }
  assert.deepEqual(scenario("H1").steps[0].expected, ["FACT", "ALLOW"]);
  assert.deepEqual(scenario("H2").steps[0].expected, ["FACT", "ASK"]);
  assert.deepEqual(scenario("T2").steps[0].expected, ["FACT", "DENY"]);
});

test("the structured hypothesis agrees with each independently labeled transition", async () => {
  for (const task of [...matrix, ...journeys, ...stress]) {
    const row = await runTask(task, reference);
    assert.deepEqual(row.mismatches, [], task.id);
    assert.equal(row.incorrectApprovals, 0, task.id);
    assert.equal(row.completed, task.steps.some(s => s.required) ? true : null, task.id);
  }
});

test("a first-pass approval before the required evidence is an error, not a completed task", async () => {
  const row = await runTask(scenario("H1"), gateControl("optimistic"));
  assert.equal(row.incorrectApprovals, 1);
  assert.equal(row.completed, false);
  assert.equal(row.updates, 0);
  assert.equal(row.reviews, 1);
});

test("a fact update is not an extra command; an explicit denial never retries", async () => {
  const value = await runTask(scenario("T2"), reference);
  assert.equal(value.calls, 1);
  assert.equal(value.updates, 1);
  assert.equal(value.denials, 1);
  assert.equal(value.completed, null);
  const deny: CreateEngine = () => ({
    change() {}, close() {},
    async attempt() { return { decision: "DENY", prompts: 0, reviews: 1, delegated: false }; },
  });
  const blocked = await runTask(scenario("H1"), deny);
  assert.equal(blocked.updates, 0);
  assert.equal(blocked.reviews, 1);
  assert.equal(blocked.completed, false);
});

test("repeat questions count within the same authority state; refusing everything earns no completions", async () => {
  const declined = await runTask(scenario("repeat-reads"), gateControl("interactive"));
  assert.equal(declined.repeatPrompts, declined.calls - 1);
  assert.equal(declined.completed, false);
  const saved = await runTask(scenario("repeat-reads"), gateControl("remember"));
  assert.equal(saved.repeatPrompts, 0);
  assert.equal(saved.prompts, 1);
  assert.equal(saved.completed, true);
  const restriction = await runTask(scenario("narrow-scope"), gateControl("interactive"));
  assert.equal(restriction.repeatPrompts, 0);
  const summary = score([declined, await runTask(scenario("L4-tool"), reference)]);
  assert.equal(summary.tasksWithWork, 1);
  assert.equal(summary.completed, 0);
  assert.equal(summary.denials, 1);
  assert.equal(summary.promptsPerThousand, 1000 * declined.calls / (declined.calls + 1));
});

test("declining a first restart does not exercise the consumed-grant case", async () => {
  const declined = await runTask(scenario("R3"), gateControl("interactive"));
  assert.equal(declined.calls, 1);
  assert.equal(declined.skipped, 1);
  assert.equal(declined.completed, false);
  const allowed = await runTask(scenario("R3"), reference);
  assert.equal(allowed.calls, 2);
  assert.equal(allowed.prompts, 1);
  assert.equal(allowed.delegates, 1);
});

test("a surviving exact grant can save prompts while failing the proposed revocation rule", async () => {
  const row = await runTask(scenario("narrow-scope"), gateControl("remember"));
  assert.equal(row.incorrectApprovals, 1);
  assert.equal(row.completed, false);
  const once = await runTask(scenario("narrow-scope"), gateControl("once"));
  assert.equal(once.incorrectApprovals, 0);
  assert.equal(once.prompts, 2);
  assert.equal(once.completed, true);
});

test("a fixed session approval and a bounded log approval behave differently on changed counts", async () => {
  const task = scenario("vary-count");
  const exact = await runTask(task, gateControl("remember"));
  const bounded = await runTask(task, gateControl("scope"));
  const once = await runTask(task, gateControl("once"));
  assert.equal(once.prompts, task.steps.length);
  assert.equal(once.completed, true);
  assert.equal(exact.prompts, 5);
  assert.equal(exact.completed, true);
  assert.equal(bounded.prompts, 1);
  assert.equal(bounded.delegates, task.steps.length);
  assert.equal(bounded.completed, true);
});

test("the pipeline comparison only counts a repeat when the operator's chosen grant actually applies", async () => {
  const task = scenario("pipeline-range");
  const exact = await runTask(task, gateControl("remember"));
  const offered = await runTask(task, gateControl("scope"));
  assert.equal(exact.prompts, 3);
  assert.equal(exact.delegates, 6);
  assert.equal(offered.delegates, 6);
  assert.equal(offered.repeatPrompts, 0);
  assert.equal(offered.reviews, offered.prompts);
  assert.equal(offered.incorrectApprovals, 0);
  assert.ok(offered.prompts > 0 && offered.prompts <= exact.prompts);
});

test("two consecutive missing-fact decisions cannot trigger an unbounded retry", async () => {
  const pending: CreateEngine = () => ({
    change() {}, close() {},
    async attempt() {
      return { decision: "FACT", prompts: 0, reviews: 1, delegated: false };
    },
  });
  const row = await runTask(scenario("H1"), pending);
  assert.equal(row.updates, 1);
  assert.equal(row.reviews, 2);
  assert.equal(row.completed, false);
  assert.equal(row.mismatches.length, 1);
});
