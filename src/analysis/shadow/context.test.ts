import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregate } from "../../testing/shadow";
import { summarize } from "./report";

const workspace = {
  cwd: "/work",
  repositories: [{ root: "/work/example", origin: "gitlab.example.invalid" }],
  targets: ["ops@node.invalid:2222"],
};

test("a repository hint depends on the branch taken and remains diagnostic", () => {
  const query = "glab api projects/42/jobs/2";
  const success = summarize(`cd example && ${query}`, workspace);
  assert.equal(success.locations.mapped, 1);
  assert.equal(success.locations.changed, 1);
  assert.equal(success.reasons.origin, 1);
  assert.equal(success.shape, "unresolved");
  assert.equal(summarize(`cd example; ${query}`, workspace).locations.mapped, undefined);
  assert.equal(summarize("cd example && glab api --hostname other.invalid projects/42/jobs/2", workspace).locations.conflict, 1);
});

test("an unusual bound path cannot hide a destructive Git verb", () => {
  const summary = summarize(`repo='src dir'; git -C "$repo" reset --hard`, workspace);
  assert.equal(summary.shape, "unresolved");
  assert.equal(summary.effects.destructive, 1);
});

test("changing a remote invalidates later origin evidence even across local shell boundaries", () => {
  for (const change of ['git remote set-url origin "$url"', '(git remote set-url origin other)', 'git config remote.origin.url new']) {
    const summary = summarize(`${change}; glab mr list`, { ...workspace, cwd: "/work/example" });
    assert.ok(summary.locations.repositoryUnknown, change);
    assert.notEqual(summary.locations.mapped, 2, change);
  }
});

test("batch statistics never disclose bindings, workspace identifiers or target names", () => {
  const batch = aggregate([
    'repo=example; git -C "$repo" status', 'git -C "$repo" status',
    "ssh -p2222 ops@node.invalid 'docker ps; journalctl -n 20'", "ssh other.invalid 'pwd'",
  ], workspace);
  assert.equal(batch.resolvedWords, 1);
  assert.equal(batch.locations.listed, 1);
  assert.equal(batch.locations.unlisted, 1);
  assert.equal(batch.groups, 1);
  assert.equal(batch.groupedReads, 2);
  assert.equal(batch.shapes.unresolved, 2);
  assert.doesNotMatch(JSON.stringify(batch), /example|ops@|invalid|\/work|2222|journalctl/);
});
