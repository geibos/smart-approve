import assert from "node:assert/strict";
import { test } from "node:test";
import { readGroups } from "./groups";
import { parseOperations } from "./tree";

const groups = (s: string) => readGroups(parseOperations(s)).map(group => group.length);

test("group only adjacent reads, keeping an entire pipeline as one member", () => {
  assert.deepEqual(groups("pwd; uname -a | head -5; whoami"), [3]);
  assert.deepEqual(groups("pwd; id; tee file; pwd; whoami"), [2, 2]);
  assert.deepEqual(groups("git status --short; git diff --stat"), [2]);
  assert.deepEqual(groups("git -C a status; git -C b status"), []);
  assert.deepEqual(groups("git -C a status; git -C a diff --stat"), [2]);
  assert.deepEqual(groups("git -C a status; git status"), []);
  assert.deepEqual(groups("git -C a status | wc -l; git --no-pager -C a log -5"), [2]);
  assert.deepEqual(groups("git -C a status; git -C b status; git -C b log -1"), [2]);
  assert.deepEqual(groups("ssh a.invalid 'git -C a status'; ssh a.invalid 'git -C b status'"), []);
  assert.deepEqual(groups("set -e; pwd | grep '^$'; whoami"), []);
  assert.deepEqual(groups("source settings; pwd; whoami"), []);
  for (const source of ["pwd | id", "pwd && id", "pwd || id", "pwd & id", "pwd >x; id", "pwd; cd src; id",
    'pwd; echo "$(id)"', "pwd | tee file; id", "pwd |& wc; id", "pwd; wc -l", "pwd; mystery; id"]) {
    assert.deepEqual(groups(source), [], source);
  }
});

test("preserve SSH boundaries and compare the complete connection, not the command name", () => {
  assert.deepEqual(groups("ssh a.invalid 'docker ps; journalctl -n 10'"), [2]);
  assert.deepEqual(groups("ssh a.invalid 'docker ps'; ssh a.invalid 'journalctl -n 10'"), [2]);
  assert.deepEqual(groups("ssh a.invalid 'docker ps'; ssh b.invalid 'journalctl -n 10'"), []);
  assert.deepEqual(groups("ssh -p22 a.invalid 'docker ps'; ssh -p23 a.invalid 'docker ps'"), []);
  assert.deepEqual(groups(`ssh "$host" 'pwd; id'`), []);
  assert.deepEqual(groups("ssh a.invalid 'docker ps | wc -l'; pwd"), []);
  assert.deepEqual(groups("for h in a b; do pwd; id; done"), []);
});
