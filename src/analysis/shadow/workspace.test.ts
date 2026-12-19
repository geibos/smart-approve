import assert from "node:assert/strict";
import { test } from "node:test";
import type { Operation } from "./model";
import { parseOperations } from "./tree";
import { inspectWorkspace, type Workspace } from "./workspace";

// Synthetic syntax only: no command runs and none of these locations need exist.
const workspace: Workspace = {
  cwd: "/work",
  repositories: [
    { root: "/work", origin: "first.invalid" },
    { root: "/work/app", origin: "second.invalid" },
  ],
  targets: ["ops@node.invalid", "dev@other.invalid:2222"],
};
const initial = { directory: "initial", repository: "mapped" };
const changed = { directory: "changed", repository: "mapped" };
const unknown = { directory: "unknown", repository: "unknown" };

function fact(source: string, input = workspace) {
  const root = parseOperations(source);
  return inspectWorkspace(root, input).get(root);
}

test("cd distinguishes success, failure, skipped branches and unconditional continuations", () => {
  for (const [source, expected] of [
    ["cd app && git status", changed], ["cd app || git status", initial],
    ["cd app; git status", unknown], ["cd app\ngit status", unknown],
    ["cd app && pwd || git status", unknown], ["pwd && cd app || git status", initial],
    ["cd app || cd app && git status", changed], ["cd app && cd /work && git status", initial],
    ['cd "$dir" && git status', unknown], ["cd - && git status", unknown],
    ["cd -- ./app/ && git status", changed], ["cd app; cd /work && git status", initial],
  ] as const) {
    const root = parseOperations(source);
    const last = root.children.at(-1)!;
    const git = last.kind === "conditional" ? last.children.at(-1)! : last;
    assert.deepEqual(inspectWorkspace(root, workspace).get(git), expected, source);
  }
});

test("lexical directory is local to git -C; a repository is not inherited from an ancestor", () => {
  const root = parseOperations("git --no-pager -C app status; git status; git -C app/sub status; pwd");
  const facts = inspectWorkspace(root, workspace);
  assert.deepEqual(root.children.map(child => facts.get(child)), [
    changed, initial, { directory: "changed", repository: "unknown" }, { directory: "initial" },
  ]);
  assert.deepEqual(fact("git -C /work/app --no-pager status"), changed);
  assert.deepEqual(fact("git -C . status"), initial);
  assert.deepEqual(fact("git branch -C old new"), initial);
  assert.deepEqual(fact("git status", { cwd: "" }), unknown);
  assert.deepEqual(fact("git status", { ...workspace, cwd: "work" }), unknown);
  assert.deepEqual(fact("git status", { cwd: "/work" }), { directory: "initial", repository: "unknown" });
});

test("ambiguous paths, nonliteral operands and routing overrides cannot supply a repository", () => {
  for (const source of [
    "git -C /work/link/../app status", "git -C ../work status", "git -C //work status", "git -C ~ status",
    'git -C "$repo" status', "git -C -C status", "git -C /work -C app status", "git --git-dir=/work status",
    "git -c remote.origin.url=other status", "GIT_DIR=/other git -C /work status", "git ls-remote upstream",
    "git ls-remote", "git config --global --list",
  ]) assert.equal(fact(source)?.repository, "unknown", source);
  assert.deepEqual(fact("git ls-remote --heads origin"), initial);
  const resolved: Operation = { ...parseOperations('git -C "$repo" status'), argv: ["git", "-C", "app", "status"] };
  assert.deepEqual(inspectWorkspace(resolved, workspace).get(resolved), unknown);
});

test("GitLab checks the explicit host against exactly the current root; no origin is invented", () => {
  const api = "glab api --hostname second.invalid projects/42/jobs/7";
  const root = parseOperations(`${api}; cd app && ${api} && glab mr view 7`);
  const facts = inspectWorkspace(root, workspace);
  assert.deepEqual(facts.get(root.children[0]), { directory: "initial", repository: "conflict" });
  const [, local, mr] = root.children[1].children;
  assert.deepEqual(facts.get(local), changed);
  assert.deepEqual(facts.get(mr), changed);
  assert.deepEqual(fact("glab api projects/42/jobs/7"), initial);
  assert.deepEqual(fact("glab mr list"), initial);
  assert.deepEqual(fact("glab api --hostname FIRST.invalid user"), initial);
  assert.deepEqual(fact("glab api --hostname second.invalid user"), { directory: "initial", repository: "conflict" });
  assert.deepEqual(fact("glab mr merge 7"), initial);
  assert.equal(fact(api, { cwd: "/elsewhere" })?.repository, "unknown");
  for (const source of [
    "glab mr list --repo another", "glab mr merge 7 -R another", "glab api --hostname user@first.invalid projects/42/jobs/7",
    "glab api --hostname first.invalid --hostname second.invalid projects/42/jobs/7", 'glab api --hostname "$host" projects/42/jobs/7',
    "glab api https://other.invalid/projects/42/jobs/7", "glab api //other.invalid/user", "glab api --hostname other.invalid -R",
  ]) assert.equal(fact(source)?.repository, "unknown", source);
});

test("invalid or contradictory origin mappings never win by order", () => {
  const first = { root: "/work", origin: "first.invalid" };
  const second = { root: "/work/", origin: "second.invalid" };
  for (const repositories of [[first, second], [second, first]]) {
    assert.equal(fact("glab mr list", { ...workspace, repositories })?.repository, "conflict");
  }
  for (const origin of ["", "ssh://first.invalid", "user@first.invalid", "first.invalid:2222"]) {
    assert.equal(fact("glab mr list", { cwd: "/work", repositories: [{ root: "/work", origin }] })?.repository, "unknown");
  }
});

test("SSH target membership preserves literal user, host, case and port, including omissions", () => {
  for (const route of ["ops@node.invalid", "-l ops node.invalid", "-oBatchMode=yes -p2222 -ldev other.invalid",
    "-o ConnectTimeout=2 -p 2222 dev@other.invalid"]) {
    assert.deepEqual(fact(`ssh ${route} pwd`), { target: "listed" }, route);
  }
  for (const route of ["node.invalid", "OPS@node.invalid", "ops@NODE.invalid", "-p22 ops@node.invalid",
    "dev@other.invalid", "-p2222 other.invalid", "-p2223 dev@other.invalid"]) {
    assert.deepEqual(fact(`ssh ${route} pwd`), { target: "unlisted" }, route);
  }
  for (const route of ['"$host"', "-J jump ops@node.invalid", "-l ops ops@node.invalid", "-p22 -p23 ops@node.invalid"]) {
    assert.deepEqual(fact(`ssh ${route} pwd`), { target: "unknown" }, route);
  }
  assert.deepEqual(fact("ssh ops@node.invalid pwd", { cwd: "/work" }), { target: "unknown" });
  assert.deepEqual(fact("ssh ops@node.invalid pwd", { cwd: "/work", targets: [] }), { target: "unlisted" });
});

test("local substitutions keep local facts but cannot validate the surrounding transport", () => {
  const root = parseOperations(`ssh ops@node.invalid 'git status' >"$(git status)"`);
  const facts = inspectWorkspace(root, workspace);
  const [local, transport] = root.children;
  assert.deepEqual(facts.get(local), initial);
  assert.deepEqual(facts.get(transport), { target: "unknown" });
  assert.deepEqual(facts.get(transport.children[0]), unknown);
  const ssh: Operation = { ...parseOperations('ssh "$host" pwd'), argv: ["ssh", "ops@node.invalid", "pwd"], resolvedWords: 1 };
  assert.deepEqual(inspectWorkspace(ssh, workspace).get(ssh), { target: "unknown" });
});

test("remote paths and onward hops never consult the local workspace, even with absolute -C", () => {
  const root = parseOperations("ssh ops@node.invalid 'cd /work && git -C /work/app status; ssh ops@node.invalid pwd'; git status");
  const facts = inspectWorkspace(root, workspace);
  const [outer, local] = root.children;
  const [chain, nested] = outer.children[0].children;
  assert.deepEqual(facts.get(outer), { target: "listed" });
  assert.deepEqual(facts.get(chain.children[1]), unknown);
  assert.deepEqual(facts.get(nested), { target: "unknown" });
  assert.deepEqual(facts.get(local), initial);
});

test("subshells, substitutions, pipelines and background jobs cannot move the caller", () => {
  for (const source of ["(cd app && git status); git status", 'echo "$(cd app && git status)"; git status',
    "cd app && git status & git status", "cd app | git status; git status"]) {
    const root = parseOperations(source);
    const facts = inspectWorkspace(root, workspace);
    const [nested, local] = root.children;
    const inner = nested.kind === "conditional" || nested.kind === "pipeline" ? nested : nested.children[0];
    assert.deepEqual(facts.get(inner.children[1]), nested.kind === "pipeline" ? initial : changed, source);
    assert.deepEqual(facts.get(local), initial, source);
  }
});

test("opaque control flow, indirect shell state and environment overrides lose authority", () => {
  for (const prefix of ["pushd app", "popd", "eval cmd", "command cd app", "source settings", ". settings", '"$cmd"',
    "{ cd app; }", "export GIT_DIR=/other", "GIT_DIR=/other", "CDPATH=/other", "alias git=other"]) {
    const root = parseOperations(`${prefix}; git status`);
    assert.equal(inspectWorkspace(root, workspace).get(root.children[1])?.repository, "unknown", prefix);
  }
  const root = parseOperations("export GIT_DIR=/other; git -C /work status");
  assert.equal(inspectWorkspace(root, workspace).get(root.children[1])?.repository, "unknown");
});

test("an ordinary literal assignment does not override routing, unlike special shell state", () => {
  for (const prefix of ["label=app", "printf '%s' value", "(cd app) >out"]) {
    const root = parseOperations(`${prefix}; git status`);
    assert.deepEqual(inspectWorkspace(root, workspace).get(root.children[1]), initial, prefix);
  }
  for (const prefix of ["GITLAB_HOST=other.invalid", "GLAB_CONFIG_DIR=/other", "printf -v GIT_DIR /other",
    'echo "${GIT_DIR:=/other}"', "git remote set-url origin other"]) {
    const root = parseOperations(`${prefix}; glab mr list`);
    assert.equal(inspectWorkspace(root, workspace).get(root.children[1])?.repository, "unknown", prefix);
  }
});

test("oversized operator data and trees do not produce partial matches", () => {
  const targets = Array<string>(10_000).fill("ops@node.invalid");
  assert.equal(fact("ssh ops@node.invalid pwd", { ...workspace, targets })?.target, "unknown");
  const repositories = Array(10_000).fill({ root: "/work", origin: "first.invalid" });
  assert.equal(fact("git status", { ...workspace, repositories })?.repository, "unknown");
  let deep = parseOperations("git status");
  for (let i = 0; i < 100; i++) deep = { kind: "list", start: 0, end: 0, children: [deep] };
  assert.equal(inspectWorkspace(deep, workspace).size, 0);
  const huge: Operation = { ...parseOperations("git status"), argv: ["git", "ls-files", ...Array<string>(100_000).fill("a")] };
  assert.equal(inspectWorkspace(huge, workspace).size, 0);
});
