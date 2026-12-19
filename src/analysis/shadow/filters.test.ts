import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyFilter } from "./filters";

// Literal argv only; none of the programs or search patterns are run.
test("search consumes option arguments before deciding whether a file remains", () => {
  for (const argv of [
    ["grep", "-iE", "term"], ["grep", "--", "-pattern"], ["grep", "-in", "-e", "-f"],
    ["grep", "-ine", "one", "-e", "two"], ["grep", "-F", "-e", "--", "-"],
  ]) assert.deepEqual(classifyFilter(argv), { family: "stdin", effect: "filter" }, argv.join(" "));
  for (const argv of [["grep", "term", "file"], ["grep", "-e", "term", "--", "a", "b"]]) {
    assert.deepEqual(classifyFilter(argv), { family: "local", effect: "read", context: "path" });
  }
});

test("unknown, recursive, helper and file pattern flags cannot hide among operands", () => {
  for (const argv of [
    ["grep", "-r", "term"], ["grep", "-inR", "term"], ["grep", "-f", "script"],
    ["grep", "-ifscript", "term"], ["grep", "-e"], ["grep", "--"], ["grep", "-i"],
    ["grep", "term", "file", "--recursive"], ["grep", "-e", "term", "--file=list"],
    ["rg", "--pre", "tool"], ["rg", "--pre=tool", "term"], ["rg", "term", "--pre", "tool"],
    ["rg", "-E", "term"], ["rg", "-r", "term"], ["rg", "-nf", "list"], ["rg", "term", "."],
  ]) {
    const result = classifyFilter(argv);
    assert.equal(result.effect, "unknown", argv.join(" "));
    if (argv[0] === "rg") assert.equal(result.restricted, true);
  }
});

test("recognized projections and field transforms still carry the review rule", () => {
  for (const argv of [
    ["jq", "."], ["jq", "-r", ".[].id"], ["jq", "-cr", ".items[] | .owner.name"],
    ["jq", ".[0].nested[2] | .id"], ["rg", "-n", "term"], ["rg", "-iF", "--", "-x"],
    ["jq", "-r", '.[] | select(.state == "running") | .id'], ["jq", ".items[] | select(.owner.id != 42)"],
    ["sed", "-n", "3p"], ["sed", "-n", "10,20p"], ["sed", "s/from/to/g"], ["sed", "s/prefix//"],
    ["awk", "{print $1}"], ["awk", "{ print $1, $3 }"], ["awk", "-F:", "{print $2}"],
  ]) {
    assert.deepEqual(classifyFilter(argv), { family: "stdin", effect: "filter", restricted: true }, argv.join(" "));
    assert.deepEqual(classifyFilter([...argv, "data/input.txt"]), {
      family: "local", effect: "read", context: "path", restricted: true,
    }, argv.join(" "));
  }
});

test("unsupported program syntax, file options and assignments never become simple reads", () => {
  for (const argv of [
    ["jq", "-f", "program"], ["jq", "-Ldir", "."], ["jq", "--rawfile", "x", "file", "."],
    ["jq", ".", "-f", "program"], ["jq", "import \"mod\" as m; ."], ["jq", ". | env"],
    ["jq", ".items[] | select(.id)"], ["jq", ".[input]"], ["jq", ".a||.b"], ["jq", ".id |"],
    ["jq", ".[] | select(.id == input)"], ["jq", 'select(.id == "\\\\(env)")'], ["jq", "select(.id == 3) | env"],
    ["sed", "-i", "s/a/b/"], ["sed", "-n", "1,2p;w out"], ["sed", "-n", "1p\ne id"],
    ["sed", "s/a/b/e"], ["sed", "s/a/b/w file"], ["sed", "s/.*/x/"], ["sed", "s/a/b/", "-e", "e id"],
    ["awk", "-f", "program"], ["awk", "{print $1 > file}"], ["awk", "{print $1 | cmd}"],
    ["awk", "{print $1; system($0)}"], ["awk", "{print $1}", "FS=x"], ["awk", "{print $1}", "-f", "script"],
  ]) {
    const result = classifyFilter(argv);
    assert.equal(result.family, "other", argv.join(" "));
    assert.equal(result.restricted, true);
  }
  assert.equal(classifyFilter(["jq", "-f", "program"]).effect, "execute");
});

test("oversized and malformed inputs fail closed before interpreter matching", () => {
  for (const argv of [
    ["jq", ".x".repeat(4096)], ["sed", "s" + "/".repeat(8192)], ["awk", "{print $1" + " ".repeat(8192) + "}"],
    ["grep", "term", ...Array<string>(1024).fill("file")], ["grep", "term\0x"], ["rg", "x", "../dir/"],
  ]) assert.equal(classifyFilter(argv).family, "other");
});
