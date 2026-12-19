import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOperations } from "./tree";

test("local SSH calls stay separate from remote lists, pipes and redirects", () => {
  const body = "docker ps; journalctl -n 10 2>err |& head | wc -l";
  const tree = parseOperations(`ssh ops@a.invalid '${body}' >local | tail; ssh b.invalid 'docker ps'`);
  assert.equal(tree.kind, "list");
  assert.deepEqual(tree.operators, [";"]);
  const [local, second] = tree.children;
  assert.equal(local.kind, "pipeline");
  assert.deepEqual(local.operators, ["|"]);
  const [first, tail] = local.children;
  assert.deepEqual(tail.argv, ["tail"]);
  assert.equal(first.kind, "ssh");
  assert.equal(first.issue, undefined);
  assert.deepEqual(first.argv, ["ssh", "ops@a.invalid", body]);
  assert.deepEqual(first.redirects, [{ operator: ">", target: "local" }]);
  const [remote] = first.children;
  assert.equal(remote.kind, "list");
  assert.deepEqual(remote.children[0].argv, ["docker", "ps"]);
  const pipeline = remote.children[1];
  assert.deepEqual(pipeline.operators, ["|&", "|"]);
  assert.deepEqual(pipeline.children.map(c => c.argv), [["journalctl", "-n", "10"], ["head"], ["wc", "-l"]]);
  assert.deepEqual(pipeline.children[0].redirects, [{ operator: "2>", target: "err" }]);
  assert.deepEqual(second.argv, ["ssh", "b.invalid", "docker ps"]);
  assert.deepEqual(second.children[0].argv, ["docker", "ps"]);
});

test("UTF-16 spans index the containing shell, including nested SSH and substitutions", () => {
  const source = `echo 𐐀; ssh a.invalid 'echo 𐐀; ssh b.invalid "pwd | wc"'`;
  const ssh = parseOperations(source).children[1];
  assert.equal(source.slice(ssh.start, ssh.end), `ssh a.invalid 'echo 𐐀; ssh b.invalid "pwd | wc"'`);
  const nested = ssh.children[0].children[1];
  assert.equal(ssh.argv?.[2].slice(nested.start, nested.end), `ssh b.invalid "pwd | wc"`);
  const wc = nested.children[0].children[1];
  assert.equal(nested.argv?.[2].slice(wc.start, wc.end), "wc");
  const local = 'echo 𐐀"$(whoami)"';
  const sub = parseOperations(local).children[0];
  assert.equal(local.slice(sub.start, sub.end), "whoami");
});

test("conditional and background operators retain order without treating comments as separators", () => {
  const tree = parseOperations("a && b | c || d # ;\ne & f; g");
  assert.deepEqual(tree.operators, ["\n", "&", ";"]);
  assert.equal(tree.issue, "control");
  const conditional = tree.children[0];
  assert.equal(conditional.kind, "conditional");
  assert.deepEqual(conditional.operators, ["&&", "||"]);
  assert.equal(conditional.children[1].kind, "pipeline");
  for (const source of ["a &", "! a", "time a | b"]) assert.equal(parseOperations(source).issue, "control");
});

test("literal argv survives quote removal, empty arguments and ordered descriptor redirects", () => {
  const tree = parseOperations(`<input git 'st'"atus" '' a\\ b '$(not-code)' "*" 2>&1 >>'out file'`);
  assert.deepEqual(tree.argv, ["git", "status", "", "a b", "$(not-code)", "*"]);
  assert.deepEqual(tree.redirects, [
    { operator: "<", target: "input" }, { operator: "2>&", target: "1" }, { operator: ">>", target: "out file" },
  ]);
  assert.equal(tree.issue, undefined);
  assert.deepEqual(tree.children, []);
});

test("quoted assignment-like and ANSI-C arguments are literal, unquoted tilde prefixes are not", () => {
  const literal = parseOperations(`echo KEY="x:~" $'a\\tb'`);
  assert.deepEqual(literal.argv, ["echo", "KEY=x:~", "a\tb"]);
  assert.equal(parseOperations("echo KEY=x:~/file").issue, "dynamic");
});

test("expansions never become literal or truncated argv", () => {
  for (const arg of ["$arg", "${arg}", '"pre$arg"', "~", "*.ts", "a{1,2}", "$((1+2))", "`id`", "<(id)"]) {
    const tree = parseOperations(`wc ${arg} -l`);
    assert.equal(tree.issue, "dynamic", arg);
    assert.equal(tree.argv, undefined, arg);
    assert.deepEqual(tree.partialArgv, ["wc", undefined, "-l"], arg);
  }
  const tree = parseOperations('echo "${arg:-$(whoami | wc)}" <(date) `pwd`');
  assert.equal(tree.argv, undefined);
  assert.equal(tree.substitutions, 3);
  assert.deepEqual(tree.children[0].operators, ["|"]);
  assert.deepEqual(tree.children.slice(1).map(c => c.argv), [["date"], ["pwd"]]);
});

test("only standalone single-word quoted expansions preserve dynamic operand positions", () => {
  const git = parseOperations('git -C "$repo" status -- "${file}" "$(pwd)" $extra ""');
  assert.equal(git.issue, "dynamic");
  assert.equal(git.argv, undefined);
  assert.deepEqual(git.partialArgv, ["git", "-C", undefined, "status", "--", undefined, undefined, undefined, ""]);
  assert.deepEqual(git.quotedHoles, [2, 5, 6]);
  const command = parseOperations('"$cmd" -- "$@" "${files[@]}" "${var:-default}" "prefix$var" $var $(pwd) "$last"');
  assert.deepEqual(command.partialArgv, [undefined, "--", undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual(command.quotedHoles, [0, 8]);
});

test("nested substitutions count once at their own level, not per operation", () => {
  const outer = parseOperations('echo "$(printf %s "$(date)" | wc)" >"$(mktemp)"');
  assert.equal(outer.substitutions, 2);
  const [pipeline, target] = outer.children;
  assert.deepEqual(pipeline.operators, ["|"]);
  assert.equal(pipeline.children[0].substitutions, 1);
  assert.deepEqual(pipeline.children[0].children[0].argv, ["date"]);
  assert.deepEqual(target.argv, ["mktemp"]);
});

test("dynamic redirect targets and assignments retain nested operations", () => {
  const redirected = parseOperations('wc -l >"$(mktemp)"');
  assert.equal(redirected.issue, "dynamic");
  assert.deepEqual(redirected.argv, ["wc", "-l"]);
  assert.equal(redirected.redirects?.[0].target, undefined);
  assert.equal(redirected.substitutions, 1);
  assert.deepEqual(redirected.children[0].argv, ["mktemp"]);
  const assignment = parseOperations("X=$(date) env");
  assert.ok(assignment.issue);
  assert.equal(assignment.substitutions, 1);
  assert.deepEqual(assignment.children[0].argv, ["date"]);
});

test("a loop stays uncertain with its word list, body pipeline and outer redirect intact", () => {
  const tree = parseOperations('for h in $(hosts); do ssh "$h" "docker ps" | wc -l; done >result');
  assert.equal(tree.kind, "compound");
  assert.equal(tree.issue, "control");
  assert.deepEqual(tree.redirects, [{ operator: ">", target: "result" }]);
  assert.equal(tree.substitutions, 1);
  const [hosts, pipeline] = tree.children;
  assert.deepEqual(hosts.argv, ["hosts"]);
  assert.equal(pipeline.kind, "pipeline");
  assert.equal(pipeline.children[0].issue, "target");
  assert.deepEqual(pipeline.children[1].argv, ["wc", "-l"]);
});

test("SSH recognizes bounded transport options without consuming the nested shell", () => {
  const outer = parseOperations(`ssh -p '22' -lops -o BatchMode=yes -oConnectTimeout=10 a.invalid 'ssh -p65535 -l dev -oBatchMode=yes -o "ConnectTimeout=1" b.invalid "pwd && id"'`);
  assert.equal(outer.kind, "ssh");
  assert.equal(outer.issue, undefined);
  assert.equal(outer.substitutions ?? 0, 0);
  const [inner] = outer.children;
  assert.equal(inner.kind, "ssh");
  assert.equal(inner.issue, undefined);
  assert.deepEqual(inner.argv, ["ssh", "-p65535", "-l", "dev", "-oBatchMode=yes", "-o", "ConnectTimeout=1", "b.invalid", "pwd && id"]);
  assert.deepEqual(inner.children[0].operators, ["&&"]);
  assert.deepEqual(inner.children[0].children.map(c => c.argv), [["pwd"], ["id"]]);
  assert.deepEqual(parseOperations("ssh -p 22 a.invalid pwd").children[0].argv, ["pwd"]);
});

test("unsupported or ambiguous SSH options keep the transport but never infer a remote script", () => {
  for (const options of [
    "-L80:host:80", "-J other", "-A", "-F config", "--", "-o ProxyCommand=id", "-oBatchMode=no",
    `-o "BatchMode=yes ProxyCommand=id"`, "-oConnectTimeout=0", "-oConnectTimeout=1s", "-oConnectTimeout=-1",
    "-p0", "-p65536", "-p 22x", "-p -1", "-p 22 -p22", "-l -A", "-l 'bad user'", "-lops -l ops",
    "-oBatchMode=yes -o BatchMode=yes", "-o ConnectTimeout=1 -oConnectTimeout=2",
    '-p "$port"', '-p"$port"', '-l "$user"', '-o "$option"', '"$flags"',
  ]) {
    const tree = parseOperations(`ssh ${options} a.invalid pwd`);
    assert.equal(tree.kind, "ssh", options);
    assert.equal(tree.issue, "unsupported", options);
    assert.deepEqual(tree.children, [], options);
  }
  for (const source of ["ssh -p", "ssh -l", "ssh -o", "ssh -l ops dev@a.invalid pwd", "ssh -lops ops@a.invalid pwd", "ssh a.invalid '-A'"]) {
    const tree = parseOperations(source);
    assert.equal(tree.issue, "unsupported", source);
    assert.deepEqual(tree.children, [], source);
  }
});

test("unknown SSH destinations and dynamic payloads retain different facts", () => {
  const host = parseOperations('ssh -p22 "$host" "docker ps"');
  assert.equal(host.issue, "target");
  assert.deepEqual(host.partialArgv, ["ssh", "-p22", undefined, "docker ps"]);
  assert.deepEqual(host.quotedHoles, [2]);
  assert.deepEqual(host.children[0].argv, ["docker", "ps"]);
  const body = parseOperations('ssh -p22 ops@a.invalid "$command"');
  assert.equal(body.issue, "dynamic");
  assert.deepEqual(body.partialArgv, ["ssh", "-p22", "ops@a.invalid", undefined]);
  assert.deepEqual(body.children, []);
  const opaque = parseOperations("ssh -p22 a.invalid 'echo |'");
  assert.equal(opaque.children[0].issue, "syntax");
  assert.equal(opaque.substitutions ?? 0, 0);
});

test("SSH local expansions precede the transport, not its remote children", () => {
  const local = parseOperations(`X=$(date) ssh -l ops a.invalid 'echo "$(id)"' >"$(mktemp)"`);
  assert.equal(local.substitutions, 2);
  const [date, target, ssh] = local.children;
  assert.deepEqual(date.argv, ["date"]);
  assert.deepEqual(target.argv, ["mktemp"]);
  assert.equal(ssh.kind, "ssh");
  assert.equal(ssh.substitutions ?? 0, 0);
  assert.equal(ssh.children[0].substitutions, 1);
  assert.deepEqual(ssh.children[0].children[0].argv, ["id"]);
});

test("SSH does not guess a target, join a payload, or move a local substitution to a remote body", () => {
  const unknown = parseOperations('ssh "$host" "docker ps"');
  assert.equal(unknown.kind, "ssh");
  assert.equal(unknown.issue, "target");
  assert.equal(unknown.argv, undefined);
  for (const source of ["ssh -lops@a.invalid pwd", "ssh a.invalid docker ps", "ssh a.invalid"]) {
    const tree = parseOperations(source);
    assert.ok(tree.issue);
    assert.deepEqual(tree.children, []);
  }
  const local = parseOperations('ssh a.invalid "echo $(pwd)"');
  assert.equal(local.issue, "dynamic");
  assert.deepEqual(local.children[0].argv, ["pwd"]);
  assert.equal(local.substitutions, 1);
  assert.equal(local.children[1].kind, "ssh");
  assert.deepEqual(local.children[1].children, []);
  const remote = parseOperations("ssh a.invalid 'echo $(pwd)'").children[0];
  assert.equal(remote.issue, "dynamic");
  assert.deepEqual(remote.children[0].argv, ["pwd"]);
});

test("heredoc expansions are visible, but quoted bodies are not executable syntax", () => {
  const open = parseOperations("cat <<END\n$(date)\nEND");
  assert.ok(open.issue);
  assert.equal(open.substitutions, 1);
  assert.deepEqual(open.children[0].argv, ["date"]);
  const quoted = parseOperations("cat <<'END'\n$(date)\nEND");
  assert.ok(quoted.issue);
  assert.deepEqual(quoted.children, []);
});

test("malformed shells cannot supply a partial command or parser diagnostics", () => {
  for (const source of ["echo 'oops", "a |", "a &&", "cat >", "echo a\0b"]) {
    assert.deepEqual(parseOperations(source), { kind: "opaque", start: 0, end: source.length, issue: "syntax", children: [] });
  }
  assert.ok(parseOperations("# empty").issue);
  assert.ok(parseOperations("cat <<END\nbody").issue);
  assert.equal(parseOperations("ssh a.invalid 'a |'").children[0].issue, "syntax");
  assert.equal(parseOperations("echo $(a | )").children[0].issue, "syntax");
});

test("size, depth and total nodes are bounded across the analysis", () => {
  for (const source of ["a".repeat(128_001), "echo $(".repeat(80) + "a" + ")".repeat(80), "a;".repeat(5_000)]) {
    const tree = parseOperations(source);
    assert.equal(tree.kind, "opaque");
    assert.equal(tree.issue, "limit");
    assert.deepEqual(tree.children, []);
  }
});
