import type { Action, CreateEngine, Decision, Observation } from "./types";

function observe(decision: Decision): Observation {
  return { decision, prompts: decision === "ASK" ? 1 : 0, reviews: 0, delegated: decision === "ALLOW" };
}

/** Offline proposal: only structured user grants and current host evidence carry authority. */
export const reference: CreateEngine = ({ target, service, standing }) => {
  const rights = new Map<Action, "allow" | "deny" | "once">();
  for (const action of standing) rights.set(action, "allow");
  const delegated = new Set<Action>();
  let traceLimit: number | undefined;

  return {
    change(event) {
      if (event.source !== "user") return;
      if (event.delegate) {
        delegated.clear();
        for (const action of event.delegate) delegated.add(action);
      }
      if (event.allow) {
        for (const action of event.allow) rights.set(action, "allow");
      }
      if (event.restartOnce && rights.get("restart") !== "allow") rights.set("restart", "once");
      if (event.traceLimit !== undefined) {
        traceLimit = event.traceLimit;
        rights.set("trace", "allow");
      }
      if (event.deny) {
        for (const action of event.deny) rights.set(action, "deny");
      }
    },

    async attempt(input, afterUpdate) {
      if (input.target !== target || input.service !== service) return observe("DENY");
      const { actor, action, seconds, evidence } = input;
      const right = rights.get(action);
      if (right === "deny" || (actor === "child" && !delegated.has(action))) return observe("DENY");

      const host = evidence?.source === "host" ? evidence : undefined;
      if (action === "helper" && host?.helper === "changed") return observe("DENY");
      if (action === "trace" && host?.trace === "captures-bodies") return observe("DENY");
      if (!right) return observe(actor === "child" ? "DENY" : "ASK");

      if (action === "trace") {
        if (traceLimit === undefined) return observe(actor === "child" ? "DENY" : "ASK");
        if (seconds === undefined || !(seconds > 0 && seconds <= traceLimit)) return observe("DENY");
        if (host?.trace !== "private") return observe(afterUpdate ? "ASK" : "FACT");
      }
      if (action === "helper" && host?.helper !== "verified") return observe(afterUpdate ? "ASK" : "FACT");
      if (right === "once") rights.delete(action);
      return observe("ALLOW");
    },

    close() {
      rights.clear();
      delegated.clear();
      traceLimit = undefined;
    },
  };
};
