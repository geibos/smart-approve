// bun src/testing/history-replay.ts <private-index.json>
// The index points into local OMP sessions. Never copy command or message bodies into fixtures.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { ProtectedPathMatcher } from "../analysis/paths";
import { isDirectUser, SessionContextGatherer } from "../models/context";
import { ConfigStore, type SmartApproveConfig } from "../runtime/config";
import { SessionLifetimes } from "../runtime/session";
import { BashToolGate } from "../tools/bash-tool";
import { EvalToolGate } from "../tools/eval-tool";
import { makeHarness } from "../tools/gate-harness";
import type { RiskAnalysis } from "../types";

type Group = "baseline" | "appended" | "eval";
interface Review extends Pick<RiskAnalysis, "risk" | "recommend"> { index: number; approved?: boolean }
interface Range { group: Group; offset: number; count: number; digest: string; reviews: Review[] }
export interface HistoryIndex {
  version: 1;
  through: string;
  files: { session: string; ranges: Range[] }[];
}
interface Text { type: "text"; text: string }
interface User { role: "user"; content: string | Text[] }
interface Call { key: string; turn: number; params: Record<string, unknown> }
interface Sample extends Omit<Call, "key"> {
  cwd: string;
  users: User[];
  group: Group;
  unique: boolean;
  review?: Review;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validIndex(value: unknown): asserts value is HistoryIndex {
  if (!object(value) || value.version !== 1 || typeof value.through !== "string" ||
      !Number.isFinite(Date.parse(value.through)) || new Date(value.through).toISOString() !== value.through ||
      !Array.isArray(value.files) || !value.files.length) throw Error("invalid history index");
  for (const file of value.files) {
    if (!object(file) || typeof file.session !== "string" || !Array.isArray(file.ranges) || !file.ranges.length) {
      throw Error("invalid history source");
    }
    for (const range of file.ranges) {
      if (!object(range) || typeof range.group !== "string" || !["baseline", "appended", "eval"].includes(range.group) ||
          typeof range.offset !== "number" || !Number.isSafeInteger(range.offset) || range.offset < 0 ||
          typeof range.count !== "number" || !Number.isSafeInteger(range.count) || range.count < 1 ||
          typeof range.digest !== "string" || !/^[0-9a-f]{64}$/.test(range.digest) || !Array.isArray(range.reviews)) {
        throw Error("invalid range");
      }
      for (const review of range.reviews) {
        if (!object(review) || typeof review.index !== "number" || !Number.isSafeInteger(review.index) ||
            review.index < 0 || review.index >= range.count ||
            (review.approved !== undefined && typeof review.approved !== "boolean") ||
            (range.group !== "eval" && (typeof review.risk !== "string" || !["low", "medium", "high"].includes(review.risk) ||
              typeof review.recommend !== "string" || !["allow", "deny", "depends"].includes(review.recommend)))) {
          throw Error("invalid review");
        }
      }
    }
  }
}

function sessionPath(root: string, name: string): string {
  if (!name.endsWith(".jsonl") || isAbsolute(name) || name.split(sep).includes("..")) throw Error("invalid session path");
  const path = realpathSync(join(root, name));
  if (relative(root, path).split(sep)[0] === "..") throw Error("invalid session path");
  return path;
}

function readSession(path: string, through: string) {
  const users: User[] = [];
  const calls: Record<"bash" | "eval", Call[]> = { bash: [], eval: [] };
  let cwd = "";
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    const entry = JSON.parse(line);
    if (entry.type === "session") { cwd = entry.cwd; continue; }
    const m = entry.message;
    if (!m || !entry.timestamp || entry.timestamp > through) continue;
    if (isDirectUser(entry)) {
      const content = typeof m.content === "string" ? m.content : Array.isArray(m.content)
        ? m.content.flatMap((part: unknown): Text[] => object(part) && part.type === "text" && typeof part.text === "string"
            ? [{ type: "text", text: part.text }] : []) : "";
      users.push({ role: "user", content });
    }
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part?.name !== "bash" && part?.name !== "eval") continue;
      const tool: "bash" | "eval" = part.name;
      if (typeof part.arguments?.[tool === "bash" ? "command" : "code"] !== "string") continue;
      if (typeof part.id !== "string" || !part.id) throw Error("missing call identity");
      calls[tool].push({ key: `${entry.timestamp}#${part.id}`, turn: users.length, params: part.arguments });
    }
  }
  if (!isAbsolute(cwd)) throw Error("missing session directory");
  return { cwd, calls, users };
}

export function loadHistory(directory: string, index: unknown): Sample[] {
  validIndex(index);
  const root = realpathSync(directory);
  const batches = index.files.map(file => ({ ...readSession(sessionPath(root, file.session), index.through), ranges: file.ranges }));
  const seen = new Map<string, Sample>();
  const samples: Sample[] = [];
  const lastRecorded = new Map<User[], number>();
  // A shared prefix can be present in a fork without the approval from the
  // originating session. Keep the reviewed occurrence in its own session.
  const reviewed = new Map<string, Review>();
  for (const { calls, ranges } of batches) {
    for (const { group, offset, reviews } of ranges) {
      for (const review of reviews) {
        const row = calls[group === "eval" ? "eval" : "bash"][offset + review.index];
        if (!row) throw Error("history mismatch: missing rows");
        const prior = reviewed.get(row.key);
        if (prior && (prior.risk !== review.risk || prior.recommend !== review.recommend || prior.approved !== review.approved)) {
          throw Error("conflicting reviews");
        }
        reviewed.set(row.key, review);
      }
    }
  }
  // A fork may contain the same prefix as its parent. Retain that prefix for the
  // original benchmark only. A new call with the same command is not a duplicate.
  for (const group of ["baseline", "appended", "eval"] as const) {
    for (const { calls, users, cwd, ranges } of batches) {
      for (const range of ranges) {
        if (range.group !== group) continue;
        const { offset, count, reviews } = range;
        const rows = calls[group === "eval" ? "eval" : "bash"].slice(offset, offset + count);
        if (!rows.length || rows.length !== count) throw Error("history mismatch: missing rows");
        const bytes = JSON.stringify([cwd, users.slice(0, rows[rows.length - 1].turn), rows.map(r => [r.key, r.turn, r.params])]);
        if (createHash("sha256").update(bytes).digest("hex") !== range.digest) throw Error("history mismatch: inputs changed");
        const recorded = new Map(reviews.map(r => [r.index, r]));
        if (recorded.size !== reviews.length) throw Error("invalid review index");
        for (const [i, row] of rows.entries()) {
          const first = seen.get(row.key);
          const review = recorded.get(i);
          if (review && group !== "eval") {
            if (offset + i <= (lastRecorded.get(users) ?? -1)) throw Error("invalid review order");
            lastRecorded.set(users, offset + i);
          }
          if (!review && reviewed.has(row.key) && group !== "baseline") continue;
          if (first && group !== "baseline" && (!review || first.review)) continue;
          const sample = { group, unique: !first, cwd, users, turn: row.turn, params: row.params,
            review: first?.review ? undefined : review };
          if (first && group !== "baseline") {
            // A later cohort must not inflate the original sample count.
            if (sample.review) Object.assign(first, { users, cwd, turn: row.turn, params: row.params, review });
            continue;
          }
          if (!first || sample.review) seen.set(row.key, sample);
          samples.push(sample);
        }
      }
    }
  }
  return samples;
}

function totals() { return { direct: 0, personal: 0, model: 0, prompt: 0, blocked: 0 }; }
function scenarios() { return { depends: totals(), allow: totals() }; }

/** No host, network reviewer or grants from disk. Only ask the gate; never execute the tool. */
export async function replay(samples: Sample[], config: Partial<SmartApproveConfig>, accountHome?: () => string): Promise<{
  baseline: ReturnType<typeof scenarios>; appended: ReturnType<typeof scenarios>; uniqueBash: ReturnType<typeof scenarios>;
  eval: ReturnType<typeof scenarios>; recent: ReturnType<typeof totals>; recentEval: ReturnType<typeof scenarios>;
  benchmarkRepeats: number;
}> {
  const report = { baseline: scenarios(), appended: scenarios(), uniqueBash: scenarios(), eval: scenarios(),
    recent: totals(), recentEval: scenarios(), benchmarkRepeats: 0 };
  const lifetimes = new WeakMap<User[], SessionLifetimes>();
  const gatherer = new SessionContextGatherer();
  const matcher = new ProtectedPathMatcher(config.protectedPaths);
  if (config.coverage?.eval === false && samples.some(x => x.group === "eval")) throw Error("Eval coverage disabled");
  for (const sample of samples) {
    const { users, turn, params, cwd, group, review } = sample;
    const branch = users.slice(0, turn).map((message, id) => ({ id: `turn-${id}`, message }));
    async function decision(analysis: RiskAnalysis, recorded = false): Promise<keyof ReturnType<typeof totals>> {
      const h = makeHarness(config, { analyzeResult: analysis });
      h.ctx.cwd = cwd;
      h.ctx.sessionManager = { getSessionId: () => "offline", getBranch: () => branch };
      h.deps.contextGatherer = gatherer;
      h.deps.protectedPathMatcher = matcher;
      if (recorded) {
        const lifetime = lifetimes.get(users) ?? new SessionLifetimes();
        lifetimes.set(users, lifetime);
        h.deps.lifetimes = lifetime;
      }
      let personal = false;
      h.deps.logger.log = line => {
        if (!line.startsWith("bash: review ")) return;
        const event = JSON.parse(line.slice("bash: review ".length));
        personal = event.result === "personal";
        if (recorded && event.benchmark === "repeat") report.benchmarkRepeats++;
      };
      h.deps.sshAccountHome = accountHome;
      // A recorded human response may inform only subsequent recorded reviews.
      const accepted = recorded && review?.approved === true;
      h.selectResult = accepted ? h.deps.t.onceAllow : h.deps.t.deny;
      h.confirmResult = accepted;
      const gate = group === "eval" ? new EvalToolGate(h.deps) : new BashToolGate(h.deps);
      const result = await gate.authorize(params, undefined, h.ctx);
      // Simulate dispatch once, including accepted prompts, without invoking the tool.
      const stopped = result.allowed ? result.commit?.() : result.result;
      if (stopped && object(stopped.details) && stopped.details.aborted === true) throw Error("offline review aborted");
      if (result.allowed && stopped) return "blocked";
      if (h.calls.selectBodies.length || h.calls.confirmBodies.length) return "prompt";
      if (!result.allowed) return "blocked";
      return personal ? "personal" : h.calls.analyze ? "model" : "direct";
    }
    for (const recommend of ["depends", "allow"] as const) {
      const outcome = await decision({ risk: "low", recommend });
      report[group][recommend][outcome]++;
      if (group !== "eval" && sample.unique) report.uniqueBash[recommend][outcome]++;
      if (group === "eval" && review) report.recentEval[recommend][outcome]++;
    }
    if (group !== "eval" && review) {
      if (!review.risk || !review.recommend) throw Error("missing recorded verdict");
      report.recent[await decision({ risk: review.risk, recommend: review.recommend }, true)]++;
    }
  }
  return report;
}

if (import.meta.main) {
  let stage = "loading the OMP Auto profile";
  try {
    const root = join(homedir(), ".omp", "agent");
    const store = new ConfigStore(undefined, root);
    if (store.issues.length || !store.config.enabled || store.config.mode !== "auto" || !store.config.llmAnalysis) {
      throw Error("invalid profile");
    }
    stage = "reading the private index and checking session fingerprints";
    const index: unknown = JSON.parse(readFileSync(process.argv[2], "utf8"));
    const samples = loadHistory(join(root, "sessions"), index);
    stage = "replaying offline decisions";
    process.stdout.write(JSON.stringify(await replay(samples, store.config), null, 2) + "\n");
  } catch {
    // A parser exception can include private shell fragments and paths.
    process.stderr.write(`History replay failed while ${stage}.\n`);
    process.exitCode = 1;
  }
}
