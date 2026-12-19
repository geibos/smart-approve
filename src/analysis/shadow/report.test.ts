import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregate } from "../../testing/shadow";
import { BashToolGate } from "../../tools/bash-tool";
import { makeHarness, run } from "../../tools/gate-harness";
import { summarize } from "./report";

test("the whole flow matters, not just the last filter", () => {
  assert.equal(summarize("pwd | head -10").shape, "read");
  assert.equal(summarize("mystery | head -10").shape, "unresolved");
  assert.equal(summarize("head -10").shape, "context");
  assert.equal(summarize("pwd | wc -l > report").shape, "mutation");
  assert.equal(summarize("pwd | wc -l; mystery").shape, "unresolved");
  assert.notEqual(summarize("pwd | git status").shape, "read");
  assert.notEqual(summarize("pwd && pwd").shape, "read");
});

test("SSH keeps the remote transport and nested flow distinct from local reads", () => {
  const diagnostic = summarize("ssh ops@node.invalid 'docker logs --tail 5 web | wc -l'");
  assert.equal(diagnostic.shape, "context");
  assert.equal(diagnostic.commands, 3);
  assert.equal(diagnostic.pipelines, 1);
  assert.equal(diagnostic.families.ssh, 1);
  assert.equal(diagnostic.effects.filter, 1);
  assert.equal(summarize(`ssh "$HOST" 'docker ps'`).shape, "unresolved");
  assert.notEqual(summarize("ssh host.invalid 'pwd; pwd' | wc -l").shape, "read");
});

test("an implicit API origin or an unverified path is not a self-contained local read", () => {
  const implicit = summarize("glab api 'projects/42/pipelines?per_page=20'");
  assert.equal(implicit.shape, "unresolved");
  assert.equal(implicit.reasons.origin, 1);
  assert.equal(summarize("glab api --hostname gitlab.example.invalid 'projects/42/pipelines?per_page=20'").shape, "context");
  assert.equal(summarize("ls -la ../other").shape, "context");
  assert.equal(summarize("pwd 2>&1").effects.write, undefined);
  assert.equal(summarize("pwd 2>&1-").effects.write, undefined);
  const deletion = summarize("glab api -X DELETE projects/42");
  assert.equal(deletion.shape, "unresolved");
  assert.equal(deletion.reasons.origin, 1);
  assert.equal(deletion.effects.destructive, 1);
  assert.equal(summarize("pwd 2>report").effects.write, 1);
});

test("known command positions survive only a single quoted Git directory operand", () => {
  const query = summarize('git -C "$repo" status --short --branch');
  assert.equal(query.shape, "unresolved");
  assert.equal(query.effects.read, 1);
  assert.equal(query.reasons.path, 1);
  assert.equal(summarize('git -C $repo status').effects.read, undefined);
  assert.equal(summarize('git -C "$repo" reset --hard').effects.destructive, 1);
  assert.equal(summarize('git --no-pager -C "$repo" reset -q --hard "$rev"').effects.destructive, 1);
  assert.equal(summarize("git reset -- --hard").effects.destructive, undefined);
  const remote = summarize('git -C "$repo" ls-remote origin');
  assert.equal(remote.reasons.origin, 1);
  assert.equal(remote.reasons.path, 1);
  assert.equal(summarize('git -C "$repo" "$action"').effects.read, undefined);
  assert.equal(summarize('git -C "$repo" status "$path"').effects.read, undefined);
  assert.equal(summarize('$(whoami) git status').effects.read, undefined);
});

test("known syntax cannot suppress upstream review or allow an unresolved data source", () => {
  const filtered = summarize("pwd | jq -r '.[].id'");
  assert.equal(filtered.effects.filter, 1);
  assert.equal(filtered.shape, "restricted");
  assert.equal(summarize("unknown | sed -n '1,10p'").shape, "unresolved");
  assert.equal(summarize("pwd | grep term file").shape, "context");
  for (const flags of ["-EF", "-F -E"]) assert.equal(summarize(`pwd | grep ${flags} term`).shape, "unresolved");
  assert.equal(summarize("glab api 'projects/42/merge_requests/1' | jq '.id'").reasons.origin, 1);
});

test("dependency counts distinguish transport, substitution, redirected pipes and state", () => {
  const bundle = summarize(`cd repo && ssh -o BatchMode=yes host.invalid 'docker ps | wc -l'; pwd`);
  assert.equal(bundle.dependencies.remote, 1);
  assert.equal(bundle.dependencies.pipe, 1);
  assert.equal(bundle.dependencies.success, 1);
  assert.equal(bundle.dependencies.order, 1);
  assert.equal(bundle.dependencies.state, 2);
  const nested = summarize('echo "$(pwd | wc -l)" || whoami');
  assert.equal(nested.dependencies.substitution, 1);
  assert.equal(nested.dependencies.failure, 1);
  assert.equal(nested.dependencies.pipe, 1);
  assert.equal(summarize("pwd > out | wc -l").dependencies.redirected, 1);
  assert.equal(summarize("pwd 2>&1 | wc -l").dependencies.pipe, 1);
  assert.equal(summarize("pwd |& head").dependencies.combined, 1);
  assert.equal(summarize("pwd | head <input").dependencies.redirected, 1);
  assert.equal(summarize("cd repo | wc -l; pwd").dependencies.state, undefined);
  assert.equal(summarize("ssh a.invalid 'cd repo; pwd'; pwd").dependencies.state, 1);
  assert.equal(summarize('repo=$(pwd); git -C "$repo" status').dependencies.state, 1);
  assert.equal(summarize("LANG=C git status; pwd").dependencies.state, undefined);
  assert.equal(summarize("pwd 2>&1- | wc -l").dependencies.redirected, 1);
  assert.equal(summarize("pwd 2>&report").shape, "unresolved");
  assert.equal(summarize("pwd >&report").effects.write, 1);
  const dynamic = summarize(`ssh "$(hostname)" 'pwd' >out | wc -l`);
  assert.equal(dynamic.dependencies.redirected, 1);
  assert.equal(dynamic.reasons.target, 1);
  assert.equal(summarize('ssh a.invalid "echo $(pwd)"').reasons.dynamic, 1);
  assert.equal(dynamic.effects.write, 1);
  assert.equal(summarize(`ssh "$@" 'pwd'`).dependencies.remote, undefined);
  assert.equal(summarize(`ssh $hosts 'pwd'`).dependencies.remote, undefined);
});

test("a known write survives incomplete syntax and names never enter diagnostics", () => {
  const summary = summarize("unknown-private-prog $(pwd) > /private/report");
  assert.equal(summary.shape, "unresolved");
  assert.equal(summary.effects.write, 1);
  assert.doesNotMatch(JSON.stringify(summary), /private|report|unknown-private-prog/);
  assert.equal(summarize("pwd; $(").shape, "unresolved");
});

test("literal prefixes preserve known hazards but never prove a read", () => {
  const rm = summarize('rm "$file"');
  assert.equal(rm.shape, "unresolved");
  assert.equal(rm.effects.destructive, 1);
  assert.equal(rm.reasons.review, 1);
  assert.equal(summarize('sudo "$cmd"').effects.privilege, 1);
  assert.equal(summarize('docker rm "$name"').effects.destructive, 1);
  assert.equal(summarize('sort -o "$file"').effects.write, 1);
  const implicit = summarize('glab api -X DELETE "$path"');
  assert.equal(implicit.effects.destructive, 1);
  assert.equal(implicit.reasons.origin, 1);
  const fixedHost = summarize('glab api --hostname gitlab.example.invalid -X DELETE "projects/$id"');
  assert.equal(fixedHost.shape, "unresolved");
  assert.equal(fixedHost.effects.destructive, 1);
  assert.equal(fixedHost.reasons.origin, undefined);
  assert.equal(summarize('head "$path"').effects.filter, undefined);
  assert.equal(summarize('git status "$path"').effects.read, undefined);
  assert.equal(summarize('pwd | tee | wc -l').shape, "read");
  assert.equal(summarize('pwd | tee report').shape, "mutation");
});

test("batch counts separate calls and operations and discard private inputs", () => {
  const batch = aggregate(["pwd | wc -l", "unknown-private > /private/report", "pwd"]);
  assert.equal(batch.calls, 3);
  assert.equal(batch.commands, 4);
  assert.equal(batch.pipelines, 1);
  assert.equal(batch.dependencies.pipe, 1);
  assert.equal(batch.shapes.read, 2);
  assert.equal(batch.shapes.unresolved, 1);
  assert.equal(batch.effects.write, 1);
  assert.doesNotMatch(JSON.stringify(batch), /private|report|pwd/);
});

test("shadow skips service input and cannot turn an existing exact grant into a new review", async () => {
  const h = makeHarness({ shadowAnalysis: true }, { isAllowed: true });
  h.ctx = { ...h.ctx, cwd: process.cwd() };
  const logs: string[] = [];
  h.deps.logger.log = message => { if (message.startsWith("bash: shadow ")) logs.push(message); };
  const gate = new BashToolGate(h.deps);
  const input = { command: "ssh host.invalid 'docker ps'" };
  assert.ok((await gate.authorize(input, undefined, h.ctx, "proc")).allowed);
  assert.deepEqual(logs, []);
  assert.ok((await gate.authorize(input, undefined, h.ctx)).allowed);
  assert.equal(h.calls.analyze, 0);
  assert.deepEqual(h.calls.selectBodies, []);
  assert.match(logs[0], /flagged/);
});

test("opt-in shadow logs cannot change the human decision, reviewer calls or delegation", async () => {
  async function exercise(shadowAnalysis: boolean) {
    const h = makeHarness({ shadowAnalysis });
    h.ctx = { ...h.ctx, cwd: process.cwd() };
    const logs: string[] = [];
    h.deps.logger.log = message => { if (message.startsWith("bash: shadow ")) logs.push(message); };
    h.selectResult = h.deps.t.deny;
    const results = [];
    for (const command of ["pwd", "ssh ops@private.invalid 'docker ps'", "rm -rf /"]) {
      results.push(await run(BashToolGate, h, { command }));
    }
    return { logs, behavior: { results, calls: h.calls } };
  }
  const off = await exercise(false);
  const on = await exercise(true);
  assert.deepEqual(on.behavior, off.behavior);
  assert.deepEqual(off.logs, []);
  assert.equal(on.behavior.calls.delegate, 1);
  assert.equal(on.logs.length, 3);
  assert.doesNotMatch(on.logs.join("\n"), /private|ops@|rm -rf|pwd/);
  assert.match(on.logs[2], /critical/);
});
