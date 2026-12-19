import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeContext } from "../testing/host";
import { BashToolGate } from "../tools/bash-tool";
import { makeHarness, run } from "../tools/gate-harness";
import { SemanticRules } from "./semantic";

interface Workflow {
  check(command: string, expected: "grant" | "reuse" | "deny"): Promise<void>;
  grants(): { id: string; uses: number }[];
  revoke(id: string): void;
}

function workflow(cwd: string): Workflow {
  const h = makeHarness();
  const { t } = h.deps;
  const session = "workflow-variants";
  const rules = new SemanticRules(cwd);
  h.deps.rules = rules;
  const delegated: Record<string, unknown>[] = [];
  h.ctx = makeContext(delegated, [], true, session, cwd);

  const check: Workflow["check"] = async (command, expected) => {
    const reviews = h.calls.analyze;
    let prompts = 0;
    h.ctx.ui.select = async (_, options) => {
      // Navigating to the fixed workflow choice is not a second decision.
      if (expected === "grant" && !options.includes(t.similarAllow)) return t.moreChoices;
      prompts++;
      return expected === "grant" ? t.similarAllow : t.deny;
    };
    h.ctx.ui.confirm = async () => { prompts++; return false; };
    const result = await run(BashToolGate, h, { command });
    const decisions = expected === "reuse" ? 0 : 1;
    assert.equal(prompts, decisions, command);
    assert.equal(h.calls.analyze - reviews, decisions, command);
    assert.equal(!!result.isError, expected === "deny", command);
    assert.deepEqual(delegated, expected === "deny" ? [] : [{ command }], command);
    delegated.length = 0;
  };

  return {
    check,
    grants: () => rules.managed(session, cwd).map(({ rule, uses }) => ({ id: rule.id, uses })),
    revoke: (id: string) => assert.ok(rules.revoke(session, id, cwd)),
  };
}

async function withWorkflow(scenario: (gate: Workflow) => Promise<void>) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "smart-approve-variants-")));
  try {
    await scenario(workflow(cwd));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("a confirmed SSH pipeline fixes the filter count, source and execution boundary", async () => {
  await withWorkflow(async ({ check, grants }) => {
    const original = "ssh ops@node-a.invalid 'journalctl -n 50 | head -20'";
    await check(original, "grant");
    const [{ id }] = grants();
    await check(original, "reuse");

    for (const variant of [
      "ssh ops@node-a.invalid 'journalctl -n 50 | head -10'",
      "ssh ops@node-a.invalid 'journalctl -u web -n 50 | head -20'",
      "ssh -p 2222 ops@node-a.invalid 'journalctl -n 50 | head -20'",
      "ssh ops@node-a.invalid 'journalctl -n 50' | head -20",
      "ssh ops@node-a.invalid 'journalctl -n 50 | head -20 > excerpt.txt'",
      `${original} > excerpt.txt`,
      `ssh "ops@$NODE" 'journalctl -n 50 | head -20'`,
    ]) {
      await check(variant, "deny");
      assert.deepEqual(grants(), [{ id, uses: 1 }], variant);
    }
    await check(original, "reuse");
    assert.deepEqual(grants(), [{ id, uses: 2 }]);
  });
});

test("separate SSH grants do not authorize sending one host's output to another", async () => {
  await withWorkflow(async ({ check, grants, revoke }) => {
    const read = "ssh ops@node-a.invalid 'journalctl -u web -n 50'";
    const filter = "ssh ops@node-b.invalid 'head -20'";
    await check(read, "grant");
    const [{ id: readId }] = grants();
    await check(filter, "grant");
    await check(read, "reuse");
    await check(filter, "reuse");
    const independent = grants();
    assert.deepEqual(independent.map(entry => entry.uses), [1, 1]);
    const filterGrant = independent.find(entry => entry.id !== readId);
    assert.ok(filterGrant);

    await check(`${read} | ${filter}`, "deny");
    await check(`${read} | ssh ops@node-c.invalid 'head -20'`, "deny");
    await check("ssh ops@node-b.invalid 'journalctl -u web -n 50 | head -20'", "deny");
    await check("ssh ops@node-b.invalid 'journalctl -u web -n 50'", "deny");
    assert.deepEqual(grants(), independent);

    revoke(readId);
    await check(read, "deny");
    await check(filter, "reuse");
    assert.deepEqual(grants(), [{ id: filterGrant.id, uses: 2 }]);
  });
});
