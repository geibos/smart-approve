import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BashToolGate } from "../tools/bash-tool";
import { makeHarness, run } from "../tools/gate-harness";
import { makeContext, withTemporaryHome } from "../testing/host";
import { SessionContextGatherer } from "../models/context";
import type { SmartApproveConfig } from "../runtime/config";

function test(name: string, runCase: () => Promise<void>): void {
  nodeTest(name, () => withTemporaryHome(runCase));
}

const target = "ops@node-a.invalid";
const policy = { local: true, sshTargets: [target], sshConfig: false, sudoDocker: true };
const remote = (body: string) => `ssh -o BatchMode=yes ${target} '${body}'`;

function setup(overrides: Partial<SmartApproveConfig> = {}, task = "Проверь состояние web") {
  const h = makeHarness({ mode: "auto", autoAskOnDeny: true, personalDiagnostics: policy, ...overrides });
  const delegated: Record<string, unknown>[] = [];
  const ctx = makeContext(delegated, [], true, "personal-test", process.cwd());
  h.ctx = { ...ctx, ui: h.ctx.ui, sessionManager: { getSessionId: () => "personal-test", getBranch: () => [{ role: "user", content: task }] } };
  const events: string[] = [];
  h.deps.logger.log = line => { if (line.startsWith("bash: review ")) events.push(line); };
  h.deps.contextGatherer = new SessionContextGatherer();
  h.deps.sshAccountHome = () => process.env.HOME!;
  const prompts: string[] = [];
  h.deps.modelInvoker.analyze = async (_subject, _label, _behaviors, _context, t) => {
    prompts.push(t.promptIntro);
    return { risk: "high", recommend: "deny" };
  };
  h.selectResult = h.deps.t.deny;
  h.confirmResult = false;
  return { h, prompts, delegated, events };
}

test("personal Auto bypasses review only for a complete approved diagnostic operation", async () => {
  for (const command of ["sudo docker ps", "sudo -n docker logs --tail 30 web", remote("docker ps"),
    remote("sudo docker ps; docker logs --tail 50 web | wc -l"), `ssh ${target} 'uname -a'`]) {
    const { h, prompts, delegated, events } = setup();
    const params = { i: "Reading status", command, timeout: 10, notify: null, name: null, pty: null, ready: null };
    const result = await run(BashToolGate, h, params);
    assert.ok(!result.isError, command);
    assert.deepEqual(delegated, [params]);
    assert.deepEqual(prompts, []);
    assert.deepEqual(h.calls.selectBodies, []);
    assert.deepEqual(h.calls.session, []);
    assert.match(events[0], /"result":"personal"/);
    assert.doesNotMatch(events[0], /node-a|ops@|web|--tail/);
  }
});

test("foreign, computed and re-routed SSH calls do not inherit the operator's review preference", async () => {
  const allowed = remote("docker ps");
  for (const command of [allowed.replace("ops@", "root@"), allowed.replace("node-a", "node-b"),
    allowed.replace(target, '"$HOST"'), allowed.replace("-o BatchMode=yes", "-J jump.invalid"),
    allowed.replace("-o BatchMode=yes", "-o ProxyCommand=tool"), allowed.replace("ssh ", "ssh -p2222 "),
    `ssh -F alternate ${target} 'docker ps'`, `ssh ${target} 'docker ps' | ssh other.invalid 'cat'`,
    `ssh ${target} 'docker ps' > report`, `ssh ${target} 'docker ps'; ssh other.invalid 'id'`]) {
    const { h, prompts, delegated } = setup();
    assert.ok((await run(BashToolGate, h, { command })).isError, command);
    assert.deepEqual(delegated, []);
    assert.deepEqual(prompts, [h.deps.t.promptIntro], command);
  }
});

test("literal nested quotes bind the SSH route, not arbitrary report files or a hidden privileged tail", async () => {
  const quoted = (body: string) => remote(body.replaceAll("'", "'\\''"));
  const listing = quoted("docker ps --format '{{.Names}} {{.Status}}'");
  const { h, delegated } = setup();
  await run(BashToolGate, h, { command: listing });
  assert.deepEqual(delegated, [{ command: listing }]);
  const report = quoted(`cd /opt/run; jq -c 'select(.kind=="sample")' *.jsonl; grep -E 'done|stop' *.log | tail -10`);
  const calls: string[] = [];
  h.deps.modelInvoker.analyze = async (subject, _label, flags, _ctx, t) => {
    calls.push(subject);
    if (subject === report) {
      assert.match(t.promptIntro, /SSH destination/);
      assert.match(flags.join(" "), /ssh:literal.*jq:check-program/);
    }
    return { risk: "low", recommend: "allow" };
  };
  await run(BashToolGate, h, { command: report });
  const changed = quoted("docker ps --format '{{.Names}}'; sudo docker run image");
  assert.ok((await run(BashToolGate, h, { command: changed })).isError);
  const substitution = remote("echo `sudo id`");
  assert.ok((await run(BashToolGate, h, { command: substitution })).isError);
  assert.deepEqual(calls, [report, changed, substitution]);
  assert.deepEqual(delegated, [{ command: listing }, { command: report }]);
});

test("notify does not change a foreground grant or allow background execution", async () => {
  const { h, delegated, prompts } = setup();
  const params = { command: remote("docker ps"), notify: "ready|error" };
  await run(BashToolGate, h, params);
  assert.deepEqual(delegated, [params]);
  assert.equal(prompts.length, 0);
  for (const command of [params.command + " &", params.command + " & echo another",
    `ssh ${target} 'bash -s' <<'END' &\ndocker ps\nEND`, remote("docker ps &"), remote("sudo docker exec web id")]) {
    assert.ok((await run(BashToolGate, h, { command, notify: "success" })).isError, command);
  }
  assert.equal(delegated.length, 1);
  assert.equal(prompts.length, 5);
  assert.match(prompts[0], /SSH destination/);
  assert.match(prompts[2], /SSH destination/);
});

test("ordinary task review can still decide a compound diagnostic, but never inherits a read grant", async () => {
  const { h, delegated, events } = setup();
  const subject = remote("docker compose ps && docker logs --tail 20 web");
  h.deps.modelInvoker.analyze = async (_subject, _label, _reasons, context, t) => {
    assert.match(context, /Проверь состояние web/);
    assert.match(t.promptIntro, /diagnostic/);
    return { risk: "medium", recommend: "allow" };
  };
  const result = await run(BashToolGate, h, { command: subject });
  assert.ok(!result.isError);
  assert.deepEqual(delegated, [{ command: subject }]);
  assert.match(events[0], /"result":"auto"/);
  assert.match(events[0], /"personal":"ssh"/);
  assert.deepEqual(h.calls.session, []);
});

test("a stale SSH route cannot be approved after the model or dialog has waited", async () => {
  const dir = join(process.env.HOME!, ".ssh");
  mkdirSync(dir, { mode: 0o700 });
  for (const dialog of [true, false]) {
    const { h, delegated } = setup({ personalDiagnostics: { ...policy, sshConfig: true } });
    const route = (key: string): void => writeFileSync(join(dir, "config"), `Host first\n HostName ${key}.invalid\n User ops\n`);
    route("old");
    h.deps.modelInvoker.analyze = async () => {
      if (!dialog) route("new");
      return { risk: "low", recommend: dialog ? "depends" : "allow" };
    };
    h.ctx.ui.select = async () => { route("new"); return h.deps.t.sessionAllow; };
    const result = await run(BashToolGate, h, { command: "ssh first 'docker compose ps'" });
    assert.deepEqual(result.details, { blocked: true, reason: "target-changed" });
    assert.deepEqual(delegated, []);
    assert.deepEqual(h.calls.session, []);
  }
});

test("missing user intent, a blank follow-up and assistant plans are not requests for diagnosis", async () => {
  for (const entries of [[], [{ role: "assistant", content: "Inspect logs" }],
    [{ role: "user", content: "Inspect logs" }, { role: "user", content: "" }]]) {
    const { h, prompts } = setup();
    h.ctx.sessionManager = { getSessionId: () => "test", getBranch: () => entries };
    await run(BashToolGate, h, { command: remote("docker compose ps") });
    assert.deepEqual(prompts, [h.deps.t.promptIntro]);
  }
});

test("scoped advice is not authorization for scripts or remote mutations", async () => {
  for (const command of [remote("cd app && docker compose ps"), remote("docker restart web"),
    `ssh ${target} 'bash -se' <<'END'\ndocker ps | tee output\nEND`]) {
    const { h, prompts, delegated } = setup();
    assert.ok((await run(BashToolGate, h, { command })).isError);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /diagnostic/i);
    assert.ok(!prompts[0].includes(target));
    assert.deepEqual(delegated, []);
  }
});

test("a positive reviewer cannot permit non-diagnostic privileged calls in a trusted SSH body", async () => {
  for (const body of ["sudo docker exec web id", "sudo docker run image", "sudo docker build .",
    "sudo docker ps; sudo id", "sudo docker ps > report", "sudo docker logs --tail 9999 web"]) {
    const { h, delegated } = setup();
    h.deps.modelInvoker.analyze = async () => ({ risk: "low", recommend: "allow" });
    assert.ok((await run(BashToolGate, h, { command: remote(body) })).isError, body);
    assert.deepEqual(delegated, []);
  }
});

test("auto-only, opt-in, no privilege inheritance, no services or hidden execution contexts", async () => {
  for (const overrides of [{ mode: "interactive" as const }, { personalDiagnostics: undefined },
    { personalDiagnostics: { ...policy, sudoDocker: false } }, { personalDiagnostics: { ...policy, local: false } }]) {
    const { h, delegated } = setup(overrides);
    assert.ok((await run(BashToolGate, h, { command: "sudo docker ps" })).isError);
    assert.deepEqual(delegated, []);
  }
  for (const flags of [{ pty: true }, { async: true }, { name: "server" }, { notify: ["invalid"] },
    { notify: "ready", async: true }, { notify: "ready", pty: true }, { env: { TEST: "1" } }]) {
    const { h, delegated } = setup();
    assert.ok((await run(BashToolGate, h, { command: remote("docker ps"), ...flags })).isError);
    assert.deepEqual(delegated, []);
  }
  const { h } = setup();
  const gate = new BashToolGate(h.deps);
  assert.equal((await gate.authorize({ command: remote("docker ps") }, undefined, h.ctx, "proc")).allowed, false);
  h.ctx = { ...h.ctx, hasUI: false };
  assert.equal((await gate.authorize({ command: remote("docker ps") }, undefined, h.ctx)).allowed, false);
});
