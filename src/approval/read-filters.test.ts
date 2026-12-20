import { test } from "node:test";
import assert from "node:assert/strict";
import { readFilter } from "./read-filters";

function check(expected: boolean, ...commands: string[][]): void {
  for (const argv of commands) assert.equal(readFilter(argv), expected, JSON.stringify(argv));
}

test("jq accepts literal projections and bounded queries on the supplied stream", (): void => {
  check(true,
    ["jq", "."], ["jq", "-r", ".[].state.status"], ["jq", ".jobs[].steps[].status"],
    ["jq", "-rc", "-M", ".[] | {id, status, pipeline:.head_pipeline.status}"],
    ["jq", "-se", "map(select(.active == true and (.count >= 2 or .status != null))) | length"],
    ["jq", "-r", '.issues[] | [.key, .fields.summary, (.fields.assignee.name // "-")] | @tsv'],
    ["jq", "-r", '.items | map(.name) | join(", ")'], ["jq", 'keys | join("\\t")'],
    ["jq", '[limit(25; .results[]? | select(.status == "В работе") | {key, title:.fields.summary})]'],
    ["jq", '.data[:20][] | .["job-name"]'], ["jq", ".items[2:10] | map(.id)"],
    ["jq", ".[-5:][] | .id"], ["jq", ".jobs[0].id"], ["jq", ".[-1]"],
    ["jq", ".[] | select(.archived | not) | .name"], ["jq", ".fields | keys | length > 0"],
    ["jq", ".fields | .summary,.description,.status.name"],
    ["jq", '.[] | select(.state | startswith("open")) | .title'],
    ["jq", '.body | split("\\n")[] | select(test("status|issue";"i"))'],
    ["jq", '.items | map(select(.name | contains("job")))'],
    ["jq", "." + "x".repeat(499)],
  );
});

test("jq never takes a second source, a program file, or a non-approved option", (): void => {
  check(false,
    ["jq"], ["jq", "-r"], ["jq", "-r", ".", "input.json"], ["jq", ".", "-"], ["jq", ".", "-e"],
    ["jq", "-f", ".foo"], ["jq", "-rf", ".foo"], ["jq", "-L.", ".foo"], ["jq", "-n", "."],
    ["jq", "--argfile", "x", "file", "."], ["jq", "--slurpfile", "x", "file", "."],
    ["jq", "--rawfile", "x", "file", "."], ["jq", "-r -c", "."], ["jq", "--", "."],
  );
});

test("jq rejects implicit inputs, interpolation, executable constructs and unknown builtins at any depth", (): void => {
  for (const expression of [
    "env", "$ENV", ". | env.PATH", ". env", ".[] | $ENV.HOME", ". | input", ". | inputs", "input_filename",
    'import "lib" as x; .', 'include "lib"; .', '"\\(env)"', '. | join("\\(input)")', '."\\($ENV)"',
    '{id, status: (env | keys)}', '{x: .foo, y: input}', "[limit(5; inputs)]", "map(select(.id == input))",
    "..", ".[] | .. | .id", "recurse", "repeat(.)", "while(true; .)", "range(10000000)", "def f: f; f",
    'select(test("a+"))', 'match(".")', "@sh", "debug", "halt_error", "builtins", "custom(.)", "modulemeta",
    'select(test("(a+)+"))', 'test("a||b")', 'test("a";"g")', 'split("")', 'split("a\\\\(env)")',
    '.title,env', '.a,(input)', '.a,.b,', '.a,.b,.c,.d,.e,.f,.g,.h,.i', 'contains(env)',
    '. | "$(id)"', '. | "`id`"', ". |= .id", ". as $x | $x", ".id # comment", ". | .id; .", ". | .id && .name",
  ]) assert.equal(readFilter(["jq", "-r", expression]), false, expression);
});

test("jq rejects malformed or excessive syntax and multiplicative projections", (): void => {
  for (const expression of [
    "", "  ", ".\0", ".\n", ".\r | .", ". |", "| .", ". || .", ".foo..bar", "select()", "select(.x == )",
    "map(.id", "{id, status:}", "{,}", "{id,}", "[.x,,.y]", '.foo | "oops', 'join(.x)', "limit(.n; .[])",
    "limit(0; .[])", "limit(201; .[])", ".[1:]", ".[:]", ".[5:1]", ".[0:201]", ".[999999999999]", ".[env]",
    "." + "x".repeat(500), "(".repeat(100) + "." + ")".repeat(100), "select(.[])", "{a:.[], b:.[]}",
    "[.,.] | ".repeat(20) + ".", "[.] | @tsv | [.] | @tsv",
  ]) assert.equal(readFilter(["jq", expression]), false, expression);
});

test("simple filters accept only stdin projections and bounded ranges", (): void => {
  check(true,
    ["wc"], ["wc", "-l"], ["wc", "-wc"], ["head"], ["head", "-n", "200"], ["tail", "-10"], ["tail", "-n25"],
    ["grep", "error"], ["grep", "-i", "not ready"], ["grep", "-Fi", "node.name"], ["grep", "-Ei", "warn|error"],
    ["cut", "-c1-80"], ["cut", "-f", "1,3"], ["cut", "-d:", "-f2"], ["cut", "-d", " ", "-f", "1-3"],
    ["sort"], ["sort", "-nr"], ["sort", "-u"], ["uniq"], ["uniq", "-c"], ["sed", "-n", "1,25p"], ["sed", "-n", "2p"],
    ["awk", "{print $1}"], ["awk", "{ print $2, $3, $NF }"],
  );
});

test("no filter may redirect, consume a file, follow, load a program or reinterpret a pattern as a flag", (): void => {
  check(false,
    [], ["cat"], ["/tmp/head"], ["sh"], ["xargs", "id"], ["wc", "--files0-from=file"], ["wc", "-l", "file"],
    ["head", "file"], ["head", "-n", "5", "file"], ["tail", "-f"], ["tail", "-n", "+1"], ["head", "-n", "201"],
    ["grep", "-i", "-r"], ["grep", "-F", "--recursive"], ["grep", "-f", "file"], ["grep", "-e", "ok", "file"],
    ["grep", "ok", "file"], ["grep", ".*"], ["grep", "-P", "a"], ["grep", "-E", "(a+)+"], ["grep", "a\nb"],
    ["cut", "-c1-"], ["cut", "-c0"], ["cut", "-f2-1"], ["cut", "-d", "-f1", "file"], ["cut", "-f1", "file"],
    ["sort", "-o", "out"], ["sort", "-roout"], ["sort", "--compress-program=cmd"], ["sort", "-n", "input"],
    ["uniq", "-c", "in", "out"], ["uniq", "-", "out"], ["sed", "-n", "1,201p"], ["sed", "-n", "1p", "file"],
    ["sed", "-n", "1,2w file"], ["sed", "-n", "1p;e cmd"], ["sed", "-n", "1p\nr file"], ["sed", "-i", "1p"],
    ["awk", "{print $1}", "file"], ["awk", "{print $1;getline}"], ["awk", "{print $1 > file}"],
    ["awk", "{print ENVIRON}"], ["awk", "{print $1 | cmd}"], ["awk", "-f", "file"], ["awk", "{print $1}\n"],
  );
});
