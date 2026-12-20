import assert from "node:assert/strict";
import { test } from "node:test";
import { getI18n } from "../i18n";
import { diagnosticsFor, noteSelection, noteVerdict } from "./diagnostics";
import type { RuleReview } from "./semantic";

const scope = "ssh private-host :: docker";
const form = { version: 2, key: "private-key", target: "private-container", limit: { option: "--tail", max: 30 } } as const;
const match = {
  rule: { id: "r987", text: "private-note", scope }, forms: [form], level: "session", model: "private-model", uses: 0,
} as const;

test("diagnostics retain only categories, including after a scope recheck and a malformed verdict", () => {
  const diagnostics = diagnosticsFor({});
  const event = diagnostics.begin("interactive");
  noteSelection(event, { scope, form, project: "/private-path", operations: ["private-tool"], match });
  noteSelection(event, { scope, form, storageError: true });
  noteVerdict(event, { risk: "private-risk", recommend: "private-reply", detail: "private-detail" }, null);
  event.prompt = "interactive";
  event.issue = "invalid-reply";
  const logs: string[] = [];
  diagnostics.finish(event, {
    allowed: false, source: "user", result: { content: [{ type: "text", text: "private-label" }] },
  }, { log: line => logs.push(line) });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^bash: review /);
  const { run, ...record } = JSON.parse(logs[0].slice("bash: review ".length));
  assert.ok(run);
  assert.deepEqual(record, {
    seq: 1, mode: "interactive", form: "range", selection: "storage-error", risk: "unknown", recommend: "unknown",
    decision: "no-verdict", issue: "invalid-reply", prompt: "interactive", result: "denied",
  });
  const summary = diagnostics.summary(getI18n("en"));
  assert.doesNotMatch(summary, /private-|r987/);
  assert.match(summary, /storage-error.*invalid-reply.*denied/);
  assert.match(summary, /matched=0/);
});

test("parallel session lifetimes can each start at one without mixing their reviews", () => {
  const logs: string[] = [];
  const logger = { log: (line: string) => logs.push(line) };
  const a = diagnosticsFor({}), b = diagnosticsFor({});
  for (const session of [a, b, a]) {
    session.finish(session.begin("auto"), { allowed: true, source: "model" }, logger);
  }
  const [first, other, last] = logs.map(line => JSON.parse(line.slice("bash: review ".length)));
  assert.equal(first.run, last.run);
  assert.notEqual(first.run, other.run);
  assert.deepEqual([first.seq, other.seq, last.seq], [1, 1, 2]);
});

test("only successful scope reuse is counted, and totals outlive the last five outcomes", () => {
  const diagnostics = diagnosticsFor({});
  const logs: string[] = [];
  const logger = { log: (line: string) => logs.push(line) };
  const review: RuleReview = { scope, form, match };
  for (const revoked of [true, false]) {
    const event = diagnostics.begin("interactive");
    noteSelection(event, review);
    event.result = "reused";
    diagnostics.finish(event, revoked ? { allowed: false, source: "grant-revoked", result: { content: [] } }
      : { allowed: true, source: "allowlist" }, logger);
  }
  const saved = diagnostics.begin("interactive");
  noteSelection(saved, { scope, form, exceededLimit: { max: 20, requested: 30 } });
  noteVerdict(saved, { risk: " Medium ", recommend: "Depends" }, null);
  saved.prompt = "interactive";
  saved.save = "created";
  diagnostics.finish(saved, { allowed: true, source: "user" }, logger);
  diagnostics.finish(diagnostics.begin("interactive"), { allowed: true, source: "allowlist" }, logger);
  const automatic = diagnostics.begin("auto");
  automatic.personal = "ssh";
  noteVerdict(automatic, { risk: "LOW", recommend: "yes" }, { verdict: "allow", reason: "ai-risk" });
  diagnostics.finish(automatic, { allowed: true, source: "model" }, logger);
  const personal = diagnostics.begin("auto");
  personal.benchmark = "repeat";
  diagnostics.finish(personal, { allowed: true, source: "personal" }, logger);

  assert.match(logs[0], /"result":"grant-revoked"/);
  assert.doesNotMatch(logs.join("\n"), /private-|r987/);
  const summary = diagnostics.summary(getI18n("zh"));
  for (const total of ["reviewed=6", "matched=2", "reused=1", "exact=1", "created=1", "prompted=1", "personal=1"]) {
    assert.ok(summary.includes(total), summary);
  }
  assert.doesNotMatch(summary, /#1 |private-|r987/);
  assert.match(summary, /#2 .*match.*reused/);
  assert.match(summary, /#3 .*exceeded.*medium depends decision=no-verdict.*manual created/);
  assert.match(summary, /#4 .*exact/);
  assert.match(summary, /#5 .*low allow decision=allow.*profile=ssh.*auto/);
  assert.match(summary, /#6 .*benchmark=repeat personal/);
});
