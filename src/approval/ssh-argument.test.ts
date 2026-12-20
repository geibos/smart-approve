import assert from "node:assert/strict";
import { test } from "node:test";
import type { Word } from "unbash";
import { simpleCommand } from "../analysis/shell/syntax";
import { sshArgument } from "./ssh-argument";

function argument(raw: string): Word {
  const args = simpleCommand(`ssh host ${raw}`)?.suffix;
  const word = args?.[1];
  assert.ok(args?.length === 2 && word?.type === "Word" && word.text === raw, raw);
  return word;
}

test("decodes one local quoting layer without interpreting the remote pipeline", () => {
  const raw = String.raw`'jq -r '\''.items[] | select(.ok) | .name'\'' data.json | grep -E '\''a|b'\'''`;
  assert.equal(sshArgument(argument(raw)), "jq -r '.items[] | select(.ok) | .name' data.json | grep -E 'a|b'");
  assert.equal(sshArgument(argument(`'grep '"'"'a|b'"'"' log'`)), "grep 'a|b' log");
  assert.equal(sshArgument(argument(`"grep 'x y' log"`)), "grep 'x y' log");
  assert.equal(sshArgument(argument(`'echo "$HOME" $(id) *.txt'`)), 'echo "$HOME" $(id) *.txt');
  assert.equal(sshArgument(argument("'echo `sudo id`'")), "echo `sudo id`");
});

test("preserves the whole remote tail across adjacent quoted chunks", () => {
  assert.equal(sshArgument(argument(`'pwd'"; sudo "'rm -rf /tmp/example '`)), "pwd; sudo rm -rf /tmp/example ");
});

test("rejects local evaluation, nonliteral quotes and unquoted fragments", () => {
  for (const raw of [
    `"$HOME"`, `"$(id)"`, '"`id`"', "'pwd'`id`", `"$((1+2))"`, `$'pwd'`, `$"pwd"`,
    `'pwd'$x`, `'pwd'$(id)`, `'pwd'*`, `'pwd'foo`, `'pwd'foo'bar'`, String.raw`'pwd'\'`,
    String.raw`"echo \$HOME"`, `"echo !"`,
  ]) assert.equal(sshArgument(argument(raw)), undefined, raw);
});

test("rejects incomplete source coverage, damaged quotes and unbounded words", () => {
  const word = argument("'pwd'");
  const part = word.parts?.[0];
  assert.ok(part?.type === "SingleQuoted");
  const { pos, end, text, value } = word;
  const base: Word = { type: "Word", pos, end, text, value, parts: [part] };
  assert.equal(sshArgument({ ...base, text: "'pwd'*", end: end + 1 }), undefined);
  assert.equal(sshArgument({ ...base, parts: [{ ...part, pos: pos + 1 }] }), undefined);
  assert.equal(sshArgument({ ...base, text: "'pwdX", parts: [{ ...part, text: "'pwdX" }] }), undefined);
  const long = `'${"x".repeat(128_000)}'`;
  assert.equal(sshArgument({ ...base, text: long, end: pos + long.length,
    parts: [{ ...part, text: long, end: pos + long.length, value: long.slice(1, -1) }] }), undefined);
});
