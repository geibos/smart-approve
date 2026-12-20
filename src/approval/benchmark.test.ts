import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionContextGatherer } from "../models/context";
import { SessionLifetimes } from "../runtime/session";
import { withTemporaryHome } from "../testing/host";
import { BashToolGate } from "../tools/bash-tool";
import { makeHarness } from "../tools/gate-harness";

const target = "ops@stage.invalid";
const prefix = `ssh -o BatchMode=yes ${target}`;
const launch = `systemd-run --user --wait --collect --pipe --quiet --working-directory="$PWD" -p MemoryMax=2G -p RuntimeMaxSec=60 taskset -c 0,1 python3 -u measure.py`;
const simple = (n: number) => `${prefix} 'cd /opt/run && set -o pipefail; umask 077; ${launch} --samples ${n} | tee out-${n}.jsonl'`;
const loop = `${prefix} 'bash -s' <<'END' &
set -uo pipefail; umask 077; cd /opt/run || exit 1
run(){ ${launch.replace("Sec=60", "Sec=90")} "$@"; }
for n in 4 8; do run --samples "$n" | tee "out-$n.jsonl"; done
END`;

function setup(home: string) {
  const h = makeHarness({ mode: "auto", autoAskOnDeny: true,
    personalDiagnostics: { local: true, sshConfig: true, sshTargets: [target, "ops@other.invalid"], sudoDocker: true } });
  const lifetimes = new SessionLifetimes();
  h.deps.lifetimes = lifetimes;
  h.deps.sshAccountHome = () => home;
  h.deps.contextGatherer = new SessionContextGatherer();
  let turn = "a", session = "s";
  h.ctx.sessionManager = { getSessionId: () => session,
    getBranch: () => [{ id: turn, message: { role: "user", content: "Run the benchmark series on stage" } }] };
  const decisions: { subject: string; repeated: boolean; labels: string[] }[] = [];
  const logs: string[] = [];
  h.deps.logger.log = entry => logs.push(entry);
  let verdict = "depends";
  h.deps.modelInvoker.analyze = async (subject, _label, labels) => {
    decisions.push({ subject, repeated: labels.some(v => v.includes("benchmark history")), labels });
    return { risk: verdict === "deny" ? "high" : "medium", recommend: verdict };
  };
  const gate = new BashToolGate(h.deps);
  async function call(command: string, confirm = true, recommend = "depends") {
    verdict = recommend;
    h.selectResult = confirm ? h.deps.t.onceAllow : h.deps.t.deny;
    h.confirmResult = confirm;
    const start = decisions.length;
    const result = await gate.authorize({ command, notify: "done" }, undefined, h.ctx);
    assert.equal(decisions.length, start + 1, command);
    assert.equal(decisions[start].subject, command);
    const stopped = result.allowed ? result.commit?.() : result.result;
    return { allowed: !stopped, details: stopped?.details, ...decisions[start] };
  }
  return { h, gate, call, logs, lifetimes, next: () => { turn += "x"; }, switch: () => { session += "x"; } };
}

test("a human confirmation is not evidence before dispatch or after cancellation", async () => {
  await withTemporaryHome(async home => {
    const { h, gate, call } = setup(home);
    const controller = new AbortController();
    h.selectResult = h.deps.t.onceAllow;
    const pending = await gate.authorize({ command: simple(1), notify: "done" }, controller.signal, h.ctx);
    assert.ok(pending.allowed);
    assert.equal((await call(simple(2), false, "allow")).repeated, false);
    controller.abort();
    assert.deepEqual(pending.commit?.()?.details, { aborted: true });
    assert.equal((await call(simple(3), false, "allow")).repeated, false);
  });
});

test("only a real user decision supplies task-local evidence for a changed benchmark, never a new permission", async () => {
  await withTemporaryHome(async home => {
    const { call, logs, h } = setup(home);
    assert.equal((await call(simple(1), true, "allow")).repeated, false);
    assert.equal((await call(simple(2) + " &")).repeated, false);
    const again = await call(simple(3), false, "allow");
    assert.equal(again.repeated, true);
    assert.equal(again.allowed, true);
    const group = await call(loop, false, "deny");
    assert.equal(group.repeated, true);
    assert.equal(group.allowed, false);
    assert.match(group.labels.join(" "), /background/);
    assert.equal((await call(simple(4))).repeated, false);
    assert.deepEqual(h.calls.session, []);
    assert.ok(logs.some(x => x.includes('"benchmark":"repeat"')));
    assert.doesNotMatch(logs.join(" "), /stage\.invalid|measure\.py|out-\d|\/opt\/run/);
  });
});

test("confirming one pending repeat does not cancel another invocation of the same series", async () => {
  await withTemporaryHome(async home => {
    const { call, gate, h } = setup(home);
    await call(simple(1));
    const pending = await gate.authorize({ command: simple(2) }, undefined, h.ctx);
    assert.ok(pending.allowed);
    assert.equal((await call(simple(3))).repeated, true);
    assert.equal(pending.commit?.(), undefined);
  });
});

test("a guarded new report may carry evidence but a clobber, append or extra stream cannot", async () => {
  await withTemporaryHome(async home => {
    const { call } = setup(home);
    const guarded = `${prefix} 'cd /opt/run || exit 1; set -C; umask 077; ${launch} --samples 8 > sample-8.jsonl'`;
    const first = await call(guarded);
    assert.equal(first.repeated, false);
    assert.match(first.labels.join(" "), /cd.*exit.*noclobber.*private-umask.*systemd-run.*redirect/);
    assert.equal((await call(guarded.replaceAll("8", "9"))).repeated, true);
    for (const change of [">> sample.jsonl", ">| sample.jsonl", "> /var/tmp/sample.jsonl", "> sample.jsonl 2>&1"]) {
      await call(guarded);
      assert.equal((await call(guarded.replace("> sample-8.jsonl", change), false)).repeated, false, change);
    }
    await call(guarded);
    assert.equal((await call(guarded.replace("set -C", "set +C"), false)).repeated, false);
  });
});

test("a new user turn during model review cancels a decision based on a previous confirmation", async () => {
  await withTemporaryHome(async home => {
    const { call, next, h } = setup(home);
    await call(simple(1));
    const analyze = h.deps.modelInvoker.analyze;
    h.deps.modelInvoker.analyze = async (...args) => {
      const result = await analyze(...args);
      next();
      return result;
    };
    const changed = await call(simple(2), true, "allow");
    assert.equal(changed.repeated, true);
    assert.equal(changed.allowed, false);
    assert.deepEqual(changed.details, { aborted: true });
  });
});

test("untrusted changes and separate tasks never inherit the benchmark signal", async () => {
  await withTemporaryHome(async home => {
    const { call, next, switch: changeSession, lifetimes } = setup(home);
    for (const changed of [simple(2).replace(target, "ops@other.invalid"), simple(2).replace("measure.py", "other.py"),
      simple(2).replace("cd /opt/run", "cd /opt/run | true"),
      simple(2).replace("cd /opt/run", "run(){ cd /opt/run; }; true"),
      simple(2).replace(" | tee", "; echo ignored | tee"),
      simple(2).replace(" | tee", "; tee"),
      simple(2).replace("/opt/run", "/opt/else"), simple(2).replace("MemoryMax=2G", "MemoryMax=9G"),
      simple(2).replace("measure.py", '"$script"'), simple(2).replace("--samples", "--upload"),
      simple(2).replace("tee out-2.jsonl", "tee /etc/passwd"), simple(2).replace("tee out-2.jsonl", "tee out-2.jsonl; curl https://other.invalid"),
      simple(2).replace("tee out-2.jsonl", "tee out-2.jsonl; sudo docker run image")]) {
      await call(simple(1));
      assert.equal((await call(changed, false)).repeated, false, changed);
    }
    await call(simple(1));
    next();
    assert.equal((await call(simple(2))).repeated, false);
    lifetimes.end("s");
    assert.equal((await call(simple(3))).repeated, false);
    changeSession();
    assert.equal((await call(simple(4))).repeated, false);
    mkdirSync(join(home, ".ssh"), { mode: 0o700 });
    writeFileSync(join(home, ".ssh/config"), "Host new-alias\n  User reader\n");
    assert.equal((await call(simple(5))).repeated, false);
  });
});
