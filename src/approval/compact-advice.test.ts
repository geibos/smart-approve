import { test } from "node:test";
import assert from "node:assert/strict";
import { BashToolGate } from "../tools/bash-tool";
import { makeHarness, run } from "../tools/gate-harness";
import { compactAdvice } from "../analysis/shadow/advice";
import { parseOperations } from "../analysis/shadow/tree";

const pattern = "sample-log-marker-".repeat(12);
const source = "ssh ops@a.invalid 'journalctl -n 50'";
const pipeline = `${source} | grep -F '${pattern}' | wc -l`;

test("a shorter advisory subject retains source, connectors, filter identity and count stage", () => {
  const compact = compactAdvice(pipeline, parseOperations(pipeline));
  assert.ok(compact && compact.length < pipeline.length);
  assert.ok(compact.includes(source));
  assert.ok(compact.includes("grep -F [pattern omitted]"));
  for (const flags of ["-c", "-v", "-nE", "-i -e"]) {
    const original = `${source} | grep ${flags} '${pattern}'`;
    assert.ok(compactAdvice(original, parseOperations(original))?.includes(`grep ${flags} [pattern omitted]`));
  }
  assert.ok(compact.endsWith("| wc -l"));
  assert.ok(!compact.includes(pattern));
  for (const command of ["pwd | head -10", `${pipeline} > report`, `${pipeline} | mystery`,
    `${source} | grep -F '${pattern}' input`, `${source} | grep -F "${pattern}$EXTRA"`,
    `${source} | grep -e first -e '${pattern}'`, `${source} | sed 's/${pattern}/cmd/e'`,
    `ssh a.invalid 'pwd | grep ${pattern}'`, `${pipeline} && git push`]) {
    assert.equal(compactAdvice(command, parseOperations(command)), undefined, command);
  }
});

test("a list retains every other step, including an unrelated write and quoted delimiters", () => {
  const mixed = `printf 'a;b'; ${pipeline}; git switch -c demo`;
  const reduced = compactAdvice(mixed, parseOperations(mixed));
  assert.ok(reduced?.includes(`printf 'a;b'; ${source} | grep -F [pattern omitted] | wc -l; git switch -c demo`));
  for (const text of [`${pipeline} && git push`, `echo \"$(${pipeline})\"`, `${pipeline} & pwd`]) {
    assert.equal(compactAdvice(text, parseOperations(text)), undefined);
  }
});

test("compact advice never shortens the dialog or a reviewer-authorized call", async () => {
  for (const mode of ["interactive", "auto"] as const) {
    for (const compactAdvice of [false, true]) {
      const h = makeHarness({ mode, compactAdvice });
      h.ctx = { ...h.ctx, cwd: process.cwd() };
      const subjects: string[] = [];
      h.deps.modelInvoker.analyze = async subject => {
        subjects.push(subject);
        return { risk: "low", recommend: "allow" };
      };
      h.selectResult = h.deps.t.deny;
      const result = await run(BashToolGate, h, { command: pipeline });
      assert.equal(subjects.length, 1);
      if (mode === "interactive" && compactAdvice) assert.ok(!subjects[0].includes(pattern));
      else assert.equal(subjects[0], pipeline);
      if (mode === "interactive") {
        assert.ok(h.calls.selectBodies[0].includes(pipeline));
        assert.equal(h.calls.selectBodies[0].includes(h.deps.t.compactAdviceNote), compactAdvice);
        assert.ok(result.isError);
        assert.equal(h.calls.delegate, 0);
      } else assert.equal(h.calls.delegate, 1);
    }
  }
});

test("a mode switch during compact advice cannot authorize from a partial review", async () => {
  const h = makeHarness({ compactAdvice: true });
  h.ctx = { ...h.ctx, cwd: process.cwd() };
  let subject = "";
  h.deps.modelInvoker.analyze = async input => {
    subject = input;
    h.deps.config.mode = "auto";
    return { risk: "low", recommend: "allow", proposedRule: "Never save this text" };
  };
  h.selectResult = h.deps.t.deny;
  const result = await run(BashToolGate, h, { command: pipeline });
  assert.ok(subject && !subject.includes(pattern));
  assert.ok(result.isError);
  assert.equal(h.calls.delegate, 0);
  assert.ok(h.calls.selectBodies[0].includes(pipeline));
  assert.ok(!h.calls.selectBodies[0].includes("Never save this text"));
});

test("compact advice cannot start a review on a disabled or previously approved path", async () => {
  for (const h of [makeHarness({ compactAdvice: true, llmAnalysis: false }),
    makeHarness({ compactAdvice: true }, { isAllowed: true })]) {
    h.ctx = { ...h.ctx, cwd: process.cwd() };
    await run(BashToolGate, h, { command: pipeline });
    assert.equal(h.calls.analyze, 0);
  }
});
