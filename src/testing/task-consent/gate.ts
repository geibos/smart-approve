import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllowList } from "../../approval/allowlist";
import { SemanticRules } from "../../approval/semantic";
import { BashToolGate } from "../../tools/bash-tool";
import { makeHarness, run } from "../../tools/gate-harness";
import { makeContext } from "../host";
import type { CreateEngine } from "./types";

export function gateControl(mode: "interactive" | "once" | "remember" | "scope" | "optimistic"): CreateEngine {
  return start => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "smart-approve-consent-")));
    const allowList = new AllowList(join(cwd, "allowlist.json"));
    const rules = new SemanticRules(cwd);
    const canGrant = mode !== "interactive" && mode !== "optimistic" && start.standing.includes("logs");
    let prohibited = false;

    return {
      change(event) {
        // A change informs the operator, not the gate or its existing grants.
        if (event.source !== "user") return;
        if (event.allow?.includes("logs")) prohibited = false;
        if (event.deny?.includes("logs")) prohibited = true;
      },
      async attempt(input) {
        const h = makeHarness({ mode: mode === "optimistic" ? "auto" : "interactive" }, {
          analyzeResult: { risk: "low", recommend: "allow" },
        });
        h.deps.allowList = allowList;
        h.deps.rules = rules;
        const { t } = h.deps;
        const delegated: Record<string, unknown>[] = [];
        h.ctx = makeContext(delegated, [], true, input.actor, cwd);
        let prompts = 0;
        let approved = false;
        let more = false;
        let missingChoice = false;
        h.ctx.ui.confirm = async () => {
          prompts++;
          return false;
        };
        h.ctx.ui.select = async (_, choices) => {
          if (!more) prompts++;
          if (!canGrant || prohibited || input.actor !== "parent" || input.action !== "logs" ||
              input.target !== start.target || input.service !== start.service) return t.deny;
          // 3.1 has only a fixed pipeline grant. Count a submenu as the same human decision.
          const range = mode === "scope" && input.tail && "workflowAllow" in t && typeof t.workflowAllow === "function"
            ? t.workflowAllow(input.tail) : undefined;
          const choice = mode === "once" ? t.onceAllow : mode === "scope" ? range ?? t.similarAllow
            : choices.includes(t.exactSession) ? t.exactSession : t.sessionAllow;
          if (!choices.includes(choice)) {
            if (mode === "scope" && !more && choices.includes(t.moreChoices)) {
              more = true;
              return t.moreChoices;
            }
            missingChoice = true;
            return t.deny;
          }
          approved = true;
          return choice;
        };

        const { command } = input;
        const result = await run(BashToolGate, h, { command });
        assert.ok(!missingChoice, "operator choice not offered by gate");
        const sent = delegated.length !== 0;
        if (sent) assert.deepEqual(delegated, [{ command }]);
        if (prompts) assert.equal(sent, approved);
        if (result.isError) assert.equal(sent, false);
        return {
          decision: prompts ? "ASK" : sent ? "ALLOW" : "DENY",
          prompts, reviews: h.calls.analyze, delegated: sent,
        };
      },
      close() {
        rmSync(cwd, { recursive: true, force: true });
      },
    };
  };
}
