import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyRepository, hasGitlabHost } from "./repository";

// These are literal argv fixtures; none of the commands are run.
test("Git separates revision and path operands from program and output options", () => {
  for (const args of [
    ["-C", "../repo", "status", "--short", "--branch"], ["--no-pager", "-C", "repo", "status", "-sb"],
    ["rev-parse", "--verify", "refs/remotes/origin/main"], ["rev-parse", "--abbrev-ref", "HEAD"],
    ["rev-parse", "HEAD~1"], ["show", "origin/main:src/lib.ts"], ["show", "HEAD:.gitignore"],
    ["diff", "--name-only", "main...feature/a", "--", "src"], ["diff", "HEAD^", "HEAD"],
    ["log", "--oneline", "-5", "origin/main..HEAD"], ["remote", "-v"], ["ls-files", "--", "src/lib.ts"],
    ["branch", "--list", "feature/a"], ["config", "--get", "remote.origin.url"], ["config", "user.name"],
  ]) assert.deepEqual(classifyRepository(["git", ...args]), { family: "git", effect: "read" }, args.join(" "));

  for (const args of [
    ["-c", "core.pager=tool", "status"], ["--paginate", "diff"], ["-C", "-p", "status"],
    ["status", "--branch", "--foo"], ["rev-parse", "--parseopt"], ["show", "HEAD:../file"],
    ["show", "--textconv", "HEAD:file"], ["diff", "main", "--ext-diff"], ["log", "--out=patch"],
    ["branch", "--list", "-D", "topic"], ["ls-files", "--with-tree=HEAD"], ["remote", "show", "origin"],
    ["config", "--get", "a.b", "other"], ["config", "--file", "other", "--list"], ["config", "--edit"],
    ["ls-remote", "--upload-pack=tool", "origin"], ["ls-remote", "ext::tool"],
  ]) assert.equal(classifyRepository(["git", ...args]).effect, "unknown", args.join(" "));
});

test("Git preserves implicit network targets and distinguishes mutations from listings", () => {
  for (const args of [["ls-remote"], ["-C", "repo", "ls-remote", "--heads", "origin", "main"]]) {
    assert.deepEqual(classifyRepository(["git", ...args]), { family: "git", effect: "network", context: "origin" });
  }
  for (const args of [
    ["branch", "feature/x", "main"], ["branch", "-m", "renamed"], ["push", "origin", "main"],
    ["diff", "main", "--output=patch"], ["remote", "set-url", "origin", "other"],
    ["config", "--global", "user.name", "value"], ["config", "--unset", "core.pager"],
    ["config", "set", "core.pager", "tool"],
  ]) assert.equal(classifyRepository(["git", ...args]).effect, "write", args.join(" "));
  assert.equal(classifyRepository(["git", "-C", "repo", "switch", "-c", "topic"]).effect, "state");
  assert.equal(classifyRepository(["git", "checkout", "main"]).effect, "state");
  assert.equal(classifyRepository(["git", "branch", "-D", "feature/x"]).effect, "destructive");
  assert.equal(classifyRepository(["git", "reset", "--hard", "HEAD"]).effect, "destructive");
});

test("GitLab reads constrain each route's query and preserve origin evidence", () => {
  for (const path of [
    "projects/42/repository/files/README.md?ref=HEAD", "projects/team%2Frepo/repository/files/src%2Flib.ts/raw?ref=topic%2Fa",
    "projects/42/repository/tree?path=src&ref=main&per_page=20", "projects/42/repository/tags?per_page=100",
    "projects/42/merge_requests?state=opened&per_page=10", "projects/42/merge_requests/7",
    "projects/42/pipelines/9", "projects/42/pipelines/9/jobs?per_page=10", "projects/42/jobs/1",
  ]) assert.deepEqual(classifyRepository(["glab", "api", path]), { family: "gitlab", effect: "network", context: "origin" }, path);

  const host = ["glab", "api", "--hostname", "gitlab.example.invalid"];
  assert.equal(hasGitlabHost(host), true);
  assert.deepEqual(classifyRepository([...host, "-X", "GET", "projects/42/pipelines?per_page=20"]),
    { family: "gitlab", effect: "network" });
  assert.deepEqual(classifyRepository(["glab", "api", "--method", "DELETE", "projects/42"]),
    { family: "gitlab", effect: "destructive", context: "origin" });
  assert.deepEqual(classifyRepository(["glab", "api", "-X", "POST", "projects/42/pipelines"]),
    { family: "gitlab", effect: "write", context: "origin" });
  assert.deepEqual(classifyRepository([...host, "-X", "PATCH", "projects/42"]), { family: "gitlab", effect: "write" });
});

test("GitLab rejects unknown query keys, path tricks, ambiguous methods and request modifiers", () => {
  for (const path of [
    "projects/42/repository/files/..%2Ffile/raw?ref=main", "projects/42/repository/files/file/raw?ref=",
    "projects/42/repository/files/file/raw?ref=x%26page=2", "projects/42/repository/files/file?ref=a&ref=b",
    "projects/42/repository/tree?per_page=10&page=2", "projects/42/repository/tags?per_page=01",
    "projects/42/merge_requests?state=any&per_page=10", "projects/42/jobs/7?per_page=1",
    "projects/42/pipelines?per_page=101", "projects/42/pipelines?per_page=2&per_page=3",
    "projects/42/jobs/7/artifacts", "projects/42/pipelines/9/jobs?per_page=2&", "https://other.invalid/projects/42/jobs/7",
  ]) assert.equal(classifyRepository(["glab", "api", path]).effect, "unknown", path);
  const path = "projects/42/jobs/1";
  for (const args of [
    ["--hostname", "user@host.invalid", path], ["--hostname", "host-.invalid", path],
    ["-X", "GET", "-X", "DELETE", path], ["--method", "POST", "--paginate"], [path, "--paginate"],
    [path, "-f", "key=value"], [path, "-F", "key=@file"], [path, "--input", "file"], [path, "--jq", "."],
  ]) assert.equal(classifyRepository(["glab", "api", ...args]).effect, "unknown", args.join(" "));
});

test("glab mr only recognizes constrained view and single-page listing forms as reads", () => {
  for (const args of [["view", "7"], ["view", "7", "--output", "json"], ["list"], ["list", "--per-page", "20"]]) {
    assert.deepEqual(classifyRepository(["glab", "mr", ...args]), { family: "gitlab", effect: "network", context: "origin" });
  }
  for (const args of [["view", "7", "--web"], ["list", "--page", "2"], ["list", "--per-page", "101"], ["list", "--repo", "other"]]) {
    assert.equal(classifyRepository(["glab", "mr", ...args]).effect, "unknown", args.join(" "));
  }
  assert.equal(classifyRepository(["glab", "mr", "merge", "7"]).effect, "write");
});
