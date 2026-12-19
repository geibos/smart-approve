import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveBindings } from "./bindings";
import { parseOperations } from "./tree";

test("raw syntax distinguishes literal assignments and whole quoted scalar operands", () => {
  const [assign, git] = parseOperations(`repo='src dir'; git -C "$repo" diff -- "\${file}" "$@" "$(pwd)" $extra`).children;
  assert.deepEqual(assign.scalar, { name: "repo", value: "src dir" });
  assert.equal(assign.issue, "unsupported");
  assert.equal(git.argv, undefined);
  assert.deepEqual(git.partialArgv, ["git", "-C", undefined, "diff", "--", undefined, undefined, undefined, undefined]);
  assert.deepEqual(git.quotedHoles, [2, 5, 7]);
  assert.deepEqual(git.scalarRefs, [{ index: 2, name: "repo" }, { index: 5, name: "file" }]);
});

test("only a single ordinary scalar literal provides evidence for later commands", () => {
  for (const source of [
    "repo=~", "repo=a:~/b", "repo=*.ts", "repo=a{1,2}", "repo=$HOME", 'repo="${other:-x}"', "repo=$(pwd)",
    "repo=`pwd`", "repo=$((1+2))", "repo=$[1+2]", "repo=<(pwd)", "repo=(a b)", "repo[0]=a", "repo+=b", "repo=x other=y", "repo=x >out",
    "repo=x git status", "export repo=x", "GIT_DIR=x", "CDPATH=x", "IFS=x", "PATH=x", "PWD=x", "BASH_ENV=x",
    "RANDOM=0", "SECONDS=0", "EPOCHREALTIME=0", "_=x", "LINENO=0", "UID=0", "SHELLOPTS=x",
  ]) assert.equal(parseOperations(source).scalar, undefined, source);
});

test("a subshell isolates directory changes even when redirected, a brace group does not", () => {
  for (const source of ["(cd lib)", "(cd lib) >out"]) assert.equal(parseOperations(source).subshell, true, source);
  for (const source of ["{ cd lib; }", "{ cd lib; } >out"]) assert.equal(parseOperations(source).subshell, undefined, source);
});

test("Git operands retain their source holes, issue and count without changing the raw tree", () => {
  const raw = parseOperations(`repo='src dir'\nfile="a b"; git -C "$repo" diff -- "\${file}" "$file"`);
  const original = raw.children[2];
  const git = resolveBindings(raw).children[2];
  assert.deepEqual(git.argv, ["git", "-C", "src dir", "diff", "--", "a b", "a b"]);
  assert.equal(git.issue, "dynamic");
  assert.equal(git.resolvedWords, 3);
  assert.deepEqual(git.quotedHoles, [2, 5, 6]);
  assert.deepEqual(git.partialArgv, ["git", "-C", undefined, "diff", "--", undefined, undefined]);
  assert.deepEqual(original.partialArgv, git.partialArgv);
  assert.equal(original.argv, undefined);
  assert.equal(original.resolvedWords, undefined);
  assert.equal(resolveBindings(parseOperations('git -C "$repo" diff')).argv, undefined);
});

test("success chains can consume a scalar, but a state change ends propagation", () => {
  const tree = resolveBindings(parseOperations('repo=/work && cd "$repo" && git -C "$repo" status'));
  assert.deepEqual(tree.children[1].argv, ["cd", "/work"]);
  assert.equal(tree.children[1].issue, "dynamic");
  assert.equal(tree.children[2].argv, undefined);
  const repeat = resolveBindings(parseOperations('repo=lib; git -C "$repo" status; git -C "$repo" diff'));
  assert.deepEqual(repeat.children[2].argv, ["git", "-C", "lib", "diff"]);
});

test("literal data is one word even when empty or shaped like an expansion", () => {
  const tree = resolveBindings(parseOperations(`repo='~/$(pwd)'; file=''; git -C "$repo" diff -- "$file"`));
  assert.deepEqual(tree.children[2].argv, ["git", "-C", "~/$(pwd)", "diff", "--", ""]);
  assert.deepEqual(tree.children[2].children, []);
});

test("unproven assignments and shell writes cannot supply a Git directory", () => {
  for (const prefix of [
    "repo=$(pwd)", 'repo="$HOME/src"', "repo=x true", "repo=x; repo=y", "repo=x; repo+=y", "repo=x; repo=$other",
    "repo=x; read repo", "repo=x; unset repo", "repo=x; export repo=y", "repo=x; eval change", "repo=x; . file",
    "repo=x; printf -v repo y", "repo=x; declare -n repo=target", "declare -i repo; repo=x",
    'repo=x; echo "$((repo++))"', "repo=x; echo $(pwd)", "repo=x; unknown", "repo=x; set -a", "repo=x; cd lib",
    "repo=x; if test -f file; then repo=y; fi", "true && repo=x", "false || repo=x", "repo=x | cat", "echo x | read repo",
    "repo=x; echo x | read repo", "(repo=x)", "repo=x; (repo=y)", "repo=x; ssh node.invalid pwd",
  ]) {
    const git = resolveBindings(parseOperations(`${prefix}; git -C "$repo" status`)).children.at(-1);
    assert.deepEqual(git?.partialArgv, ["git", "-C", undefined, "status"], prefix);
    assert.equal(git?.argv, undefined, prefix);
    assert.equal(git?.resolvedWords, undefined, prefix);
  }
});

test("no computed executable, code, expansion, ambiguous prefix, or branch supplies an argv", () => {
  for (const source of [
    'repo=git; "$repo" status', 'repo=git; env "$repo" status', 'repo=pwd; bash -c "$repo"', 'repo=pwd; eval "$repo"',
    'repo=x; git -C $repo status', 'repo=x; git -C "$repo/src" status', 'repo=x; git -C "${repo:-lib}" status',
    'repo=x; git -C "${!repo}" status', 'repo=x; git -C "$repo" "$(pwd)"', 'repo=x; git -C "$repo" "$unknown"',
    'repo=x; LANG=C git -C "$repo" status', 'repo=x; git -C "$repo" status >"$out"', 'repo=x || cd "$repo"',
    'repo=x & cd "$repo"', 'repo=x | cd "$repo"', 'true || repo=x && cd "$repo"',
  ]) {
    const last = resolveBindings(parseOperations(source)).children.at(-1);
    assert.ok(last?.partialArgv, source);
    assert.equal(last.argv, undefined, source);
    assert.equal(last.resolvedWords, undefined, source);
  }
  const sub = resolveBindings(parseOperations('repo=lib; echo "$(cd "$repo")"')).children[1].children[0];
  assert.equal(sub.argv, undefined);
});

test("a known SSH target is still uncertain; a literal remote body starts a separate scope", () => {
  const tree = resolveBindings(parseOperations(`host=ops@node.invalid; ssh -p22 "$host" 'repo=lib; git -C "$repo" status'`));
  const ssh = tree.children[1];
  assert.equal(ssh.issue, "target");
  assert.equal(ssh.resolvedWords, 1);
  assert.equal(ssh.argv?.[2], "ops@node.invalid");
  assert.equal(ssh.partialArgv?.[2], undefined);
  assert.deepEqual(ssh.children[0].children[1].argv, ["git", "-C", "lib", "status"]);
  const outer = resolveBindings(parseOperations(`repo=local; ssh node.invalid 'cd "$repo"'`));
  assert.equal(outer.children[1].children[0].argv, undefined);
  const inner = resolveBindings(parseOperations(`ssh node.invalid 'repo=remote'; cd "$repo"`));
  assert.equal(inner.children[1].argv, undefined);
});

test("substitution never creates a remote script or shifts SSH option boundaries", () => {
  for (const source of [
    'body=pwd; ssh node.invalid "$body"', 'host=-A; ssh "$host" pwd', 'host=ops@node.invalid; ssh -l dev "$host" pwd',
    'host=node.invalid; LANG=C ssh "$host" pwd', 'host=node.invalid; ssh "$host" node.invalid pwd',
    'port=22; ssh -p "$port" node.invalid pwd',
  ]) {
    const ssh = resolveBindings(parseOperations(source)).children[1];
    assert.equal(ssh.kind, "ssh", source);
    assert.equal(ssh.argv, undefined, source);
    assert.equal(ssh.resolvedWords, undefined, source);
    if (ssh.issue === "dynamic") assert.deepEqual(ssh.children, [], source);
  }
});

test("large literals and repeated references cannot amplify the analysis input", () => {
  const long = resolveBindings(parseOperations(`repo=${"x".repeat(4096)}; cd "$repo"`));
  assert.equal(long.children[1].argv, undefined);
  const many = resolveBindings(parseOperations(`file=${"x".repeat(1000)}; git diff --${' "$file"'.repeat(200)}`));
  assert.equal(many.children[1].issue, "dynamic");
  assert.equal(many.children[1].argv, undefined);
  assert.equal(many.children[1].resolvedWords, undefined);
});
