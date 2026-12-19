import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyCommand } from "./catalog";

// Synthetic argv only. Never use a shell to split or run these examples.
test("stdin filters require exact operator, operand and flag arity", () => {
  for (const argv of [
    ["wc", "-l"], ["head", "-10"], ["tail", "-n", "20"], ["uniq", "-c"],
    ["cut", "-d", ":", "-f", "1"], ["tr", "a-z", "A-Z"], ["tr", "-d", " "],
  ]) assert.deepEqual(classifyCommand(argv), { family: "stdin", effect: "filter" });

  for (const argv of [
    ["wc", "-l", "file"], ["wc", "--files0-from=list"], ["./wc", "-l"], ["/tmp/wc", "-l"],
    ["head", "-n 10"], ["head", "-10", "file"], ["tail", "-f"], ["tail", "-n", "+1"],
    ["uniq", "input", "output"], ["cut", "-f", "1", "file"], ["tr", "-d"], ["tr", "a", "b", "c"],
    ["cut", "-d", ":", "-b", "1"], ["tail", "-n"], ["cut", "-d"],
  ]) assert.equal(classifyCommand(argv).effect, "unknown", argv.join(" "));
});

test("metadata and Git reads do not admit helper, config or output options", () => {
  assert.deepEqual(classifyCommand(["ls", "-la", "src"]), { family: "local", effect: "metadata" });
  assert.equal(classifyCommand(["pwd"]).effect, "metadata");
  for (const argv of [
    ["git", "status", "--short"], ["git", "-C", "repo", "log", "--oneline", "-5"],
    ["git", "--no-pager", "diff", "--stat"], ["git", "show", "HEAD"], ["git", "branch", "--show-current"],
  ]) assert.deepEqual(classifyCommand(argv), { family: "git", effect: "read" });
  for (const argv of [
    ["ls", "--unknown"], ["git", "-c", "core.pager=helper", "status"], ["git", "--paginate", "log"],
    ["git", "show", "--textconv"], ["git", "diff", "--ext-diff"], ["git", "log", "--out=file"],
    ["git", "status --short"], ["git", "branch", "--list", "-D", "topic"],
  ]) assert.equal(classifyCommand(argv).effect, "unknown", argv.join(" "));
  assert.deepEqual(classifyCommand(["git", "diff", "--output=patch"]), { family: "git", effect: "write", restricted: true });
  assert.equal(classifyCommand(["git", "branch", "topic"]).effect, "write");
  assert.equal(classifyCommand(["git", "branch", "-D", "topic"]).effect, "destructive");
});

test("log counts are canonical positive decimals within the diagnostic limit", () => {
  for (const n of ["1", "10", "50"]) {
    assert.deepEqual(classifyCommand(["docker", "logs", "--tail", n, "web"]), { family: "docker", effect: "read" });
    assert.deepEqual(classifyCommand(["journalctl", "-n", n]), { family: "journal", effect: "read" });
  }
  for (const n of ["", "0", "51", "-1", "+1", "01", "1e1", "1.0", "10\n", "all"]) {
    assert.equal(classifyCommand(["docker", "logs", "web", "--tail", n]).effect, "unknown", n);
    assert.equal(classifyCommand(["journalctl", `--lines=${n}`]).effect, "unknown", n);
  }
  assert.equal(classifyCommand(["docker", "logs", "web", "--tail", "5"]).effect, "read");
  assert.equal(classifyCommand(["journalctl", "-u", "web.service", "--lines=10"]).effect, "read");
});

test("transport, unbounded reads and mutations cannot masquerade as diagnostics", () => {
  assert.deepEqual(classifyCommand(["docker", "ps"]), { family: "docker", effect: "read" });
  assert.deepEqual(classifyCommand(["kubectl", "get", "pods", "-n", "demo", "-o", "wide"]), { family: "kubernetes", effect: "read" });
  for (const argv of [
    ["ssh", "host.invalid", "docker ps"], ["docker", "-H", "host.invalid", "ps"], ["docker", "ps", "--context", "prod"],
    ["docker", "logs", "web"], ["docker", "logs", "--tail", "1", "--follow"], ["docker", "logs", "--tail", "1", "web", "-f"],
    ["journalctl", "-n", "1", "-n", "2"], ["journalctl", "-n", "1", "--follow"], ["journalctl", "--file=other", "-n", "1"],
    ["kubectl", "get", "--raw=/"], ["kubectl", "get", "secrets"], ["kubectl", "get", "pods", "--as", "root"],
    ["kubectl", "get", "pods", "-o", "go-template-file=template"], ["kubectl", "--context", "prod", "get", "pods"],
  ]) assert.equal(classifyCommand(argv).effect, "unknown", argv.join(" "));
  assert.equal(classifyCommand(["docker", "exec", "web", "id"]).effect, "execute");
  assert.equal(classifyCommand(["docker", "restart", "web"]).effect, "state");
  assert.equal(classifyCommand(["journalctl", "--vacuum-time=1d"]).effect, "destructive");
  assert.equal(classifyCommand(["kubectl", "apply", "-f", "file"]).effect, "write");
  assert.equal(classifyCommand(["kubectl", "delete", "pod", "web"]).effect, "destructive");
});

test("GitLab GET is a bounded network shape, not a trusted destination", () => {
  const path = "projects/42/pipelines?per_page=20";
  for (const argv of [
    ["glab", "api", "--hostname", "gitlab.example.invalid", "-X", "GET", path],
    ["glab", "api", "--hostname", "gitlab.example.invalid", "projects/42/repository/tags?per_page=100"],
  ]) assert.deepEqual(classifyCommand(argv), { family: "gitlab", effect: "network" });
  for (const argv of [
    ["glab", "api", `https://other.invalid/${path}`], ["glab", "api", "--hostname", "user@host.invalid", path],
    ["glab", "api", "--hostname", "host-.invalid", path], ["glab", "api", "-X", "POST", "--paginate"],
    ["glab", "api", path, "-f", "key=value"], ["glab", "api", path, "--paginate"],
    ["glab", "api", "-X", "GET", "-X", "POST", path], ["glab", "api", `${path}&per_page=5`],
    ["glab", "api", "projects/42/pipelines?per_page=01"], ["glab", "api", "projects/42/pipelines?per_page=101"],
  ]) assert.equal(classifyCommand(argv).effect, "unknown", argv.join(" "));
  assert.equal(classifyCommand(["glab", "api", "-X", "POST", path]).effect, "write");
  assert.equal(classifyCommand(["glab", "api", "--method", "DELETE", path]).effect, "destructive");
});

test("classifies literal search filters separately from file access or program execution", () => {
  for (const argv of [["grep", "-iE", "term"], ["grep", "--", "-pattern"], ["rg", "-n", "term"]]) {
    assert.equal(classifyCommand(argv).effect, "filter");
  }
  assert.deepEqual(classifyCommand(["grep", "term", "file"]), { family: "local", effect: "read", context: "path" });
  for (const argv of [["grep", "-r", "term"], ["grep", "-f", "script"], ["rg", "--pre", "tool"]]) {
    assert.equal(classifyCommand(argv).effect, "unknown");
  }
  assert.equal(classifyCommand(["sed", "s" + "/".repeat(8192)]).restricted, true);
  assert.equal(classifyCommand([" sed", "1p"]).restricted, true);
  assert.equal(classifyCommand(["tee", "--help"]).effect, "unknown");
  assert.equal(classifyCommand(["tee", "-a", "log"]).effect, "write");
});

test("negative evidence survives classification, including unknown forms and interpreters", () => {
  assert.deepEqual(classifyCommand(["jq", "-r", ".[].id"]), { family: "stdin", effect: "filter", restricted: true });
  for (const argv of [["jq", "-f", "program"], ["xargs", "wc"], ["eval", "pwd"]]) {
    assert.equal(classifyCommand(argv).effect, "execute");
    assert.equal(classifyCommand(argv).restricted, true);
  }
  assert.equal(classifyCommand(["rg", "--pre", "helper", "term"]).restricted, true);
  assert.deepEqual(classifyCommand(["sort", "-o", "out"]), { family: "local", effect: "write", restricted: true });
  assert.deepEqual(classifyCommand(["date", "-s", "tomorrow"]), { family: "local", effect: "state", restricted: true });
  assert.equal(classifyCommand(["source", "script"]).effect, "execute");
  assert.equal(classifyCommand(["rm", "-rf", "tmp"]).effect, "destructive");
  assert.equal(classifyCommand(["sudo", "wc", "-l"]).effect, "privilege");
  assert.equal(classifyCommand(["bash", "-c", "pwd"]).effect, "execute");
  assert.equal(classifyCommand(["env", "wc", "-l"]).effect, "execute");
  assert.equal(classifyCommand(["cd", "repo"]).effect, "state");
  assert.equal(classifyCommand(["tee", "out"]).effect, "write");
  for (const argv of [[], ["constructor"], ["unknown", "pwd"]]) {
    assert.deepEqual(classifyCommand(argv), { family: "other", effect: "unknown" });
  }
});
