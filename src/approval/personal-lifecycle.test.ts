import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionContextGatherer } from "../models/context";
import { SessionLifetimes } from "../runtime/session";
import { testBranch, withTemporaryHome } from "../testing/host";
import { BashToolGate } from "../tools/bash-tool";
import { makeHarness } from "../tools/gate-harness";

const command = "ssh staging 'docker logs --tail 20 web | wc -l'";
function setup(home: string, reviewAll = false) {
  const h = makeHarness({ mode: "auto", autoAskOnDeny: true, reviewAll,
    personalDiagnostics: { local: true, sshConfig: true, sshTargets: [], sudoDocker: true } },
    { analyzeResult: { risk: "medium", recommend: "depends" } });
  const dir = join(home, ".ssh");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const route = (name: string) => writeFileSync(join(dir, "config"), `Host staging\n  User ops\n  HostName ${name}.invalid\n`);
  route("initial");
  h.deps.sshAccountHome = () => home;
  h.deps.contextGatherer = new SessionContextGatherer();
  const branch = testBranch();
  const lifetime = h.deps.lifetimes = new SessionLifetimes();
  h.ctx.cwd = home;
  h.ctx.sessionManager = { ...branch, getSessionId: () => "s", getBranch: () => [{ role: "user", content: "Check web logs" }] };
  h.ctx.hasPendingMessages = () => false;
  h.selectResult = h.deps.t.deny;
  branch.append();
  const events: string[] = [];
  h.deps.logger.log = message => { if (message.startsWith("bash: review ")) events.push(message); };
  return { h, branch, lifetime, route, events, gate: new BashToolGate(h.deps) };
}

test("personal Auto evidence cannot outlive input, branch changes, a queued request or a changed route", async () => {
  await withTemporaryHome(async home => {
    for (const change of ["input", "history", "queue", "route"]) {
      const { h, branch, lifetime, route, events, gate } = setup(home);
      const pending = await gate.authorize({ command }, undefined, h.ctx);
      assert.ok(pending.allowed);
      assert.equal(h.calls.analyze, 0);
      assert.deepEqual(events, []);
      if (change === "input") lifetime.input(h.ctx);
      if (change === "history") branch.append();
      if (change === "queue") h.ctx.hasPendingMessages = () => true;
      if (change === "route") route("other");
      const result = pending.commit?.();
      assert.deepEqual(result?.details, change === "route" ? { blocked: true, reason: "target-changed" } : { aborted: true });
      assert.match(events[0], change === "route" ? /target-changed/ : /aborted/);
      assert.equal(h.calls.delegate, 0);
    }
  });
});

test("an unindexed host must not dispatch a read after the user narrows the task", async () => {
  await withTemporaryHome(async home => {
    const { h, events, gate } = setup(home);
    const branch = [{ role: "user", content: "Check web logs" }];
    h.ctx.sessionManager = { getSessionId: () => "s", getBranch: () => branch };
    const pending = await gate.authorize({ command }, undefined, h.ctx);
    assert.ok(pending.allowed);
    branch.push({ role: "user", content: "No SSH access." });
    assert.deepEqual(pending.commit?.()?.details, { aborted: true });
    assert.match(events[0], /"result":"aborted"/);
  });
});

test("an aborted personal decision is recorded but not delegated", async () => {
  await withTemporaryHome(async home => {
    const { h, events, gate } = setup(home);
    const abort = new AbortController();
    const call = gate.execute({ command }, abort.signal, undefined, h.ctx);
    abort.abort();
    assert.deepEqual((await call).details, { aborted: true });
    assert.equal(h.calls.delegate, 0);
    assert.match(events[0], /"result":"aborted"/);
  });
});

test("reviewAll suppresses standing reads while keeping mandatory approval for privileged reads", async () => {
  await withTemporaryHome(async home => {
    const { h, events, gate } = setup(home, true);
    for (const subject of ["pwd", command]) {
      assert.ok((await gate.execute({ command: subject }, undefined, undefined, h.ctx)).isError);
    }
    assert.equal(h.calls.analyze, 2);
    assert.equal(h.calls.selectBodies.length, 2);
    h.deps.modelInvoker.analyze = async () => ({ risk: "low", recommend: "allow" });
    assert.ok((await gate.execute({ command: "sudo docker ps" }, undefined, undefined, h.ctx)).isError);
    assert.equal(h.calls.delegate, 0);
    assert.match(events[2], /"prompt":"mandatory"/);
  });
});
