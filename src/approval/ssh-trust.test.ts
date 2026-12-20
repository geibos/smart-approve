import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { bindSsh } from "./ssh-trust";

const home = (): string => process.env.HOME!;
function trustedSsh(destination: string, port: number | undefined, explicit: string[], config: boolean): boolean {
  return !!bindSsh(destination, port, explicit, config, home);
}

function fixture(t: TestContext): string {
  const home = mkdtempSync(join(process.cwd(), ".ssh-trust-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after((): void => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(join(home, ".ssh"), { mode: 0o700 });
  return join(home, ".ssh", "config");
}

test("explicit grants require the literal account and never imply another port", t => {
  const file = fixture(t);
  const explicit = ["reader@one.invalid"];
  assert.equal(trustedSsh("reader@one.invalid", undefined, explicit, false), true);
  assert.equal(trustedSsh("reader@one.invalid", 22, explicit, false), true);
  assert.equal(trustedSsh("reader@one.invalid", 2200, explicit, true), false);
  for (const value of ["one.invalid", "other@one.invalid", "reader@two.invalid", "reader@ONE.invalid"]) {
    assert.equal(trustedSsh(value, undefined, explicit, true), false);
  }
  for (const value of ["one", "@one", "r@@one", "-r@one", "r@-one", "r@one:22", "r@*", "r@one\n", "r@a..b", "r@%h"]) {
    assert.equal(trustedSsh(value, undefined, [value], false), false);
  }
  writeFileSync(file, "Host two.invalid\n User reader\n");
  assert.equal(trustedSsh("reader@two.invalid", undefined, explicit, false), false);
  assert.equal(trustedSsh("reader@one.invalid", undefined, explicit, true), true);
});

test("a substituted HOME, a remapped account or a stale SSH snapshot cannot confer trust", t => {
  const file = fixture(t);
  const explicit = ["reader@first"];
  writeFileSync(file, "Host first\n User reader\n HostName first.invalid\n");
  assert.equal(bindSsh("first", undefined, [], true), undefined);
  const unchanged = bindSsh("first", undefined, [], true, home);
  assert.ok(unchanged?.());
  writeFileSync(file, "Host first\n User other\n HostName second.invalid\n");
  assert.equal(unchanged?.(), false);
  assert.equal(trustedSsh("reader@first", undefined, explicit, true), false);
  assert.equal(trustedSsh("other@first", undefined, explicit, true), true);
  writeFileSync(file, "Host first\n User other\n ProxyJump jump.invalid\n");
  assert.equal(trustedSsh("reader@first", undefined, explicit, true), false);
});

test("only an explicitly authorized account can supersede the configured user", t => {
  const file = fixture(t);
  for (const user of ["", " User other\n"]) {
    writeFileSync(file, `Host first\n${user}`);
    assert.equal(trustedSsh("reader@first", undefined, ["reader@first"], true), true);
    assert.equal(trustedSsh("reader@first", 2200, ["reader@first"], true), false);
    assert.equal(trustedSsh("someone@first", undefined, ["reader@first"], true), false);
  }
  writeFileSync(file, "Host first\n User other\n LocalCommand probe");
  assert.equal(trustedSsh("reader@first", undefined, ["reader@first"], true), false);
});

test("grouped literal aliases preserve the first user and port without granting HostName", t => {
  const file = fixture(t);
  writeFileSync(file, `# synthetic config
Host *
  AddKeysToAgent yes
  IdentitiesOnly yes
  PreferredAuthentications publickey,password
  PubkeyAcceptedAlgorithms +ssh-rsa
  HostKeyAlgorithms +ssh-rsa
Host first second # shared route
  HostName endpoint.invalid
  USER = reader
  Port=2200
  IdentityFile ~/.ssh/not-present
Host second
  User other
  Port 2222
Host third
`);
  assert.equal(trustedSsh("first", undefined, [], true), true);
  assert.equal(trustedSsh("reader@second", 2200, [], true), true);
  assert.equal(trustedSsh("other@second", undefined, [], true), false);
  assert.equal(trustedSsh("second", 2222, [], true), false);
  assert.equal(trustedSsh("second", 22, [], true), false);
  assert.equal(trustedSsh("endpoint.invalid", undefined, [], true), false);
  assert.equal(trustedSsh("reader@endpoint.invalid", 2200, [], true), false);
  assert.equal(trustedSsh("third", undefined, [], true), true);
  assert.equal(trustedSsh("reader@third", undefined, [], true), false);
  assert.equal(trustedSsh("fourth", undefined, [], true), false);
});

test("wildcards, negative patterns and inherited routing cannot create a grant", t => {
  const file = fixture(t);
  for (const body of [
    "Host *", "Host f?rst", "Host first !first", "Host first *", "Host first !other",
    "Host *\n User other\nHost first\n User reader", "Host f*\n Port 2200\nHost first",
    "Host first\nHost *\n HostName elsewhere.invalid", "HostName elsewhere.invalid\nHost first",
    "Host first\nHost *\n ProxyJump elsewhere.invalid", "Host first\nInclude extra",
    "Host first\nMatch all\n User reader", "Host first\nHost other\nMatch exec probe",
  ]) {
    writeFileSync(file, body);
    assert.equal(trustedSsh("first", undefined, [], true), false);
  }
});

test("rejects active execution, forwarding, multiplexing and unknown directives", t => {
  const file = fixture(t);
  for (const directive of [
    "LocalCommand probe", "RemoteCommand probe", "ProxyCommand probe", "PermitLocalCommand yes",
    "LocalForward 1 a:2", "RemoteForward 1 a:2", "DynamicForward 1", "ForwardAgent yes", "ForwardX11 yes",
    "ControlPath socket", "ControlMaster auto", "ControlPersist yes", "CanonicalizeHostname yes",
    "UnknownOption yes",
  ]) {
    writeFileSync(file, `Host first\n ${directive}`);
    assert.equal(trustedSsh("first", undefined, [], true), false);
    writeFileSync(file, `Host first\nHost *\n ${directive}`);
    assert.equal(trustedSsh("first", undefined, [], true), false);
    writeFileSync(file, `Host first\nHost other\n ${directive}`);
    assert.equal(trustedSsh("first", undefined, [], true), true);
  }
});

test("explicit accounts cannot skip checks on ambient routing or active commands", t => {
  const file = fixture(t);
  for (const directive of ["ProxyCommand probe", "HostName elsewhere.invalid", "Port 2200", "ProxyJump jump"]) {
    writeFileSync(file, `Host *\n ${directive}`);
    for (const useConfig of [false, true]) {
      assert.equal(trustedSsh("reader@first", undefined, ["reader@first"], useConfig), false);
    }
  }
});

test("literal jump routes do not grant jump names or hide unsafe jump blocks", t => {
  const file = fixture(t);
  const route = "Host first\n ProxyJump reader@jump:2200,relay.invalid\n";
  writeFileSync(file, route);
  assert.equal(trustedSsh("first", undefined, [], true), true);
  assert.equal(trustedSsh("relay.invalid", undefined, [], true), false);
  writeFileSync(file, route + "Host jump\n HostName jump.invalid\n User reader\n Port 2200\n");
  assert.equal(trustedSsh("first", undefined, [], true), true);
  for (const extra of ["Host jump\n LocalCommand probe", "Host relay.invalid\n ProxyCommand probe", "Host jump\n ProxyJump first"]) {
    writeFileSync(file, route + extra);
    assert.equal(trustedSsh("first", undefined, [], true), false);
  }
});

test("case-ambiguous aliases and multiple jump routes do not bypass checks", t => {
  const file = fixture(t);
  for (const body of [
    "Host first\nHost FIRST\n ProxyCommand probe", "Host first\nHost FIRST\n Port 2200",
    "Host first\n ProxyJump jump\nHost JUMP\n LocalCommand probe",
    "Host first\n ProxyJump jump\n ProxyJump %h",
  ]) {
    writeFileSync(file, body);
    assert.equal(trustedSsh("first", undefined, [], true), false);
  }
});

test("malformed and dynamic config cannot expand trust", t => {
  const file = fixture(t);
  for (const line of [
    "Host", "Host = =first", "Host first\u0000", "Host first \\", "Host first \"other", "User", "User a b", "User %r",
    "Port -1", "Port 0", "Port 65536", "Port 22x", "Port 22 23", "HostName %h.invalid", "HostName a b",
    "ProxyJump %h", "ProxyJump -oOption", "ProxyJump jump:0", "ProxyJump jump,", "IdentitiesOnly maybe",
  ]) {
    writeFileSync(file, `Host first\n${line}\n`);
    assert.equal(trustedSsh("first", undefined, [], true), false);
  }
});

test("changes, removal and unsafe permissions revoke trust without a restart", t => {
  const file = fixture(t);
  writeFileSync(file, "Host first\n", { mode: 0o600 });
  assert.equal(trustedSsh("first", undefined, [], true), true);
  writeFileSync(file, "Host other\n");
  assert.equal(trustedSsh("first", undefined, [], true), false);
  assert.equal(trustedSsh("other", undefined, [], true), true);
  chmodSync(file, 0o620);
  assert.equal(trustedSsh("other", undefined, [], true), false);
  chmodSync(file, 0o600);
  chmodSync(join(file, ".."), 0o777);
  assert.equal(trustedSsh("other", undefined, [], true), false);
  chmodSync(join(file, ".."), 0o700);
  rmSync(file);
  assert.equal(trustedSsh("other", undefined, [], true), false);
  writeFileSync(`${file}.link`, "Host other\n");
  symlinkSync(`${file}.link`, file);
  assert.equal(trustedSsh("other", undefined, [], true), false);
});
