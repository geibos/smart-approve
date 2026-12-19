import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectCommand, validScope, type ShapeDiagnostic } from "./semantic-scope";

function diagnostic(command: string): ShapeDiagnostic {
  const reports: ShapeDiagnostic[] = [];
  const result = inspectCommand(command, undefined, undefined, shape => reports.push(shape));
  assert.deepEqual(result, inspectCommand(command));
  assert.equal(reports.length, 1);
  return reports[0];
}

test("standalone forms report no operands, including literal SSH payloads", () => {
  for (const [command, form] of [
    ["docker logs --tail 12 private", "docker-tail"],
    ["docker logs private -n 2", "docker-tail"],
    ["journalctl --lines=123", "journal-lines"],
    ["journalctl -u private.service --grep Secret -n 9", "journal-terms"],
    ["curl -q -m 2 https://private.invalid/secret", "curl-timeout"],
  ]) {
    assert.deepEqual(diagnostic(command), { nodes: 1, form });
    assert.deepEqual(diagnostic(`ssh -p 22 private '${command}'`), { nodes: 1, form });
  }
  for (const command of [
    "docker logs -n 1 -n 2 private", "journalctl -n 0", "journalctl -u private --grep '.*' -n 2",
    "curl -q -m 1 http://private.invalid/", "ssh private journalctl -n 3", "echo 'a | b && c'",
    "(ssh private 'journalctl -n 3')", "ssh private 'journalctl -n 3' # comment",
  ]) assert.deepEqual(diagnostic(command), { nodes: 1, form: "fixed" });
});

test("workflow diagnostics count operations without promoting a nested form", () => {
  assert.deepEqual(diagnostic("set -e; ssh private 'journalctl -n 3 | head'"),
    { nodes: 3, form: "compound", operators: ["chain", "pipe"] });
  assert.deepEqual(diagnostic("ssh private 'bash -se' <<'END'\njournalctl -n 3\nEND"),
    { nodes: 1, form: "compound", operators: ["heredoc"] });
  const loop = diagnostic('for f in a b; do echo "$(git show "$f")" | grep value > private; done');
  assert.equal(loop.nodes, 3);
  assert.equal(loop.form, "compound");
  assert.deepEqual(loop.operators?.slice().sort(), ["loop", "pipe", "redirect", "substitution"]);
  assert.deepEqual(diagnostic("docker logs -n $SECRET private"), { nodes: 1, form: "dynamic" });
});

test("unscoped and mandatory checks still report one bounded reason", () => {
  for (const [command, exclusion] of [
    [" ", "empty"], ["x".repeat(128001), "too-long"], ["echo 'private", "malformed"],
    ["id;".repeat(65), "operation-limit"], ["$PRIVATE status", "launcher"],
    ["ssh $PRIVATE id", "ssh"], ["ssh private id; ssh other id", "ssh"],
    ["echo private; systemctl reboot", "critical"],
  ]) {
    const shape = diagnostic(command);
    assert.equal(shape.exclusion, exclusion);
    assert.equal(JSON.stringify(shape).includes("private"), false);
  }
});

function semanticScope(command: string) {
  return inspectCommand(command)?.scope;
}

test("stored scopes are canonical executable or connection names, never a payload", () => {
  for (const scope of ["git", "cd", "node", "python3", "/usr/bin/docker", "ssh host", "ssh -l admin -p 2222 host", "ssh -p22 user@host"]) {
    assert.equal(validScope(scope), true, scope);
  }
  for (const scope of ["", "ssh", "ssh  host", "ssh -p 0 host", "ssh $HOST", "ssh host id",
    "ssh host; pwd", "curl -H Authorization", "ssh user@host\n", "ssh -l user another@host", "sudo"]) {
    assert.equal(validScope(scope), false, scope);
  }
});

test("simple commands share a scope only for the same executable", () => {
  assert.equal(semanticScope("git status"), "git");
  assert.equal(semanticScope("git log --grep 'two words'"), "git");
  assert.equal(semanticScope("/usr/bin/git status"), "/usr/bin/git");
  assert.equal(semanticScope("docker ps --all"), "docker");
});

test("static shell setup selects the first real executable without rebinding any step", () => {
  for (const flags of ["-e", "-eu", "-eo pipefail", "-euo pipefail", "-o pipefail"]) {
    const result = inspectCommand(`set ${flags}; echo 'MR; status && details'\nglab mr list | head`);
    assert.equal(result?.scope, "glab", flags);
    assert.equal(result?.prefixSteps, 2);
    assert.deepEqual(result?.operations, ["set", "echo", "glab", "head"]);
    assert.deepEqual(result?.operationScopes, ["set", "echo", "glab", "head"]);
  }
  assert.equal(semanticScope('echo "Checking API" && /usr/bin/curl -I https://example.invalid'), "/usr/bin/curl");
  assert.equal(semanticScope("echo status; git status; echo done"), "git");
  assert.equal(semanticScope("set -e; echo done"), "set");
  assert.equal(inspectCommand("set -e; echo done")?.prefixSteps, undefined);
});

test("nonliteral or operational shell steps are never treated as setup", () => {
  for (const line of [
    "set -- other", "set -x", "set -e extra", "set '-eo pipefail'", "set -o $option",
    "echo -n label", "echo $HOME", 'echo "$(id)"', "echo `id`", "echo *.txt", "echo ~/file",
    "echo {a,b}", "echo label > out", "FOO=1 echo label", "/bin/echo label", "echo label | cat",
    "echo label || pwd", "echo label & pwd", "(echo label; pwd)",
  ]) {
    const result = inspectCommand(`${line}; git status`);
    assert.equal(result?.prefixSteps, undefined, line);
    assert.notEqual(result?.scope, "git", line);
  }
  assert.equal(semanticScope("set -e; exec git status"), undefined);
  assert.equal(semanticScope('set -e; echo "$branch"; git status'), "echo");
  assert.equal(semanticScope("set -e; echo stage | cat; git status"), "echo");
});

test("setup preserves risk checks, directory restrictions and the SSH destination", () => {
  assert.ok(inspectCommand("set -e; echo stage; systemctl reboot")?.critical?.requiresUserApproval);
  assert.equal(inspectCommand("set -e; cd sub && git status")?.sessionOnly, true);
  const remote = inspectCommand("set -e; echo stage; ssh -p 2222 host 'uptime; pwd'");
  assert.equal(remote?.scope, "ssh -p 2222 host");
  assert.deepEqual(remote?.operations, ["set", "echo", "uptime", "pwd"]);
  assert.equal(remote?.operationScopes, undefined);
  assert.equal(remote?.prefixSteps, undefined);
  assert.equal(semanticScope("set -e; ssh host uptime; ssh other uptime"), undefined);
});

test("SSH scopes bind the literal destination and connection options, not the reviewed action", () => {
  assert.equal(semanticScope("ssh host uptime"), "ssh host");
  assert.equal(semanticScope("ssh user@host 'docker ps'"), "ssh user@host");
  assert.equal(semanticScope('ssh user@host "docker logs app"'), "ssh user@host");
  for (const connection of [
    "ssh admin@host", "ssh user@other", "ssh -p 2222 user@host", "ssh -p 22 user@host",
    "ssh -l alice -p 2222 host", "ssh -l bob -p 2222 host", "ssh -p2222 -lalice host",
    "/usr/bin/ssh user@host",
  ]) {
    assert.equal(semanticScope(`${connection} docker ps`), connection);
  }
});

test("only a literal SSH destination and statically inspectable remote series share a scope", () => {
  for (const source of ["uptime; pwd", "uptime && pwd", "docker ps | head", "uptime\npwd"]) {
    assert.equal(semanticScope(`ssh host '${source}'`), "ssh host");
    assert.equal(semanticScope(`ssh host 'bash -se' <<'END'\n${source}\nEND`), "ssh host");
    assert.equal(semanticScope(source), source.startsWith("docker") ? "docker" : "uptime");
  }
  for (const source of [
    "ssh host 'uptime; sudo id'", "ssh host 'uptime && ssh other id'", "ssh host 'echo ok; bash -c id'",
    "ssh host 'cd /etc && cat shadow'", "ssh host 'hash -p /bin/other uptime; uptime'",
    "ssh host 'bash -se' <<'END'\nshopt -s expand_aliases\nalias check=uptime\ncheck\nEND",
    "ssh host 'set -- other; pwd'", "ssh host 'pushd /etc; cat shadow'",
    "ssh host 'uptime; echo $(id)'", "ssh host 'uptime; id > file'", "ssh host 'uptime; reboot'",
    "ssh host 'bash -se' <<END\nuptime\nEND",
    "ssh host 'bash -se' <<'END'\nuptime\nEND\nid", "ssh host 'bash -se' <<'END'\nuptime\nsudo id\nEND",
    "ssh host 'bash -se' <<'END'\nuptime\n", "ssh host 'uptime &'", `ssh "$HOST" 'uptime; pwd'`,
  ]) assert.equal(semanticScope(source), undefined, source);
});

test("local review preserves pipelines, loops, redirects and command substitutions", () => {
  assert.deepEqual(inspectCommand("curl 'https://example.invalid/a?b=2' | jq '.items[]' > out")?.operations,
    ["curl", "jq"]);
  assert.deepEqual(inspectCommand('for f in a b; do echo "$(git show "$f")" | grep value; done')?.operations,
    ["echo", "git", "grep"]);
  assert.deepEqual(inspectCommand("ssh host 'uptime; pwd' && id")?.operations, ["uptime", "pwd", "id"]);
  assert.equal(semanticScope("jq .; find . -exec ssh other uptime +"), undefined);
  assert.equal(semanticScope('jq .; systemctl "$action"'), undefined);
  assert.equal(semanticScope("jq .; env ssh other uptime"), undefined);
  assert.notEqual(semanticScope("ssh host uptime | grep up"), semanticScope("ssh other uptime | grep up"));
  assert.equal(semanticScope("ssh host uptime; ssh other uptime"), undefined);
  assert.equal(semanticScope('echo ok; ssh "$HOST" id'), undefined);
  assert.ok(inspectCommand("echo ok; ssh host 'systemctl reboot'")?.critical?.requiresUserApproval);
});

test("local expressions do not broaden the remote SSH grammar", () => {
  for (const command of [
    "", " ", "FOO=1 git status", "$tool status", "echo $HOME", "echo $(id)", "echo `id`",
    "cat *.txt", "cat ~/notes", "echo {a,b}", "cat <(id)", "cat < file", "echo hi > out",
    "id &", "id # comment", "echo \"open",
    "sudo id", "env git status", "timeout 1 id", "command git status", "xargs id", "eval id",
    "bash -lc id", "/bin/sh -c id", "b\"\"ash -c id", "docker exec app sh -c id",
    "find . -exec id +", "chroot /tmp id", "ksh93 -c id", "sshpass ssh host id",
  ]) {
    assert.equal(semanticScope(`ssh host '${command}'`), undefined, `remote: ${command}`);
  }
});

test("interactive SSH, ambiguous destinations, nested SSH and unbound options fail closed", () => {
  for (const command of [
    "ssh", "ssh host", "ssh host ''", "ssh host '   '", "ssh $host uptime", "ssh user@ uptime",
    "ssh a@b@c id", "ssh 'host other' id", "ssh ssh://host:2222 id", "ssh host ssh other id",
    "ssh -p 0 host id", "ssh -p 65536 host id", "ssh -p abc host id", "ssh -p 22 -p 23 host id",
    "ssh -l alice bob@host id", "ssh -l alice -l bob host id", "ssh host -p 2222 id",
    "ssh -t host id", "ssh -A host id", "ssh -L 8000:db:80 host id", "ssh -J jump host id",
    "ssh -F config host id", "ssh -o HostName=other host id", "ssh host 'echo ok' '&& id'",
  ]) assert.equal(semanticScope(command), undefined, command);
});
