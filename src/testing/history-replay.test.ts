import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadHistory, replay, type HistoryIndex } from "./history-replay";
import { withTemporaryHome } from "./host";

const config = {
  mode: "auto" as const, autoAskOnDeny: true,
  personalDiagnostics: { local: true, sshConfig: false, sshTargets: ["ops@stage.invalid"], sudoDocker: true, apiReads: true },
};

test("history keeps inherited baseline rows, excludes new duplicates, and preserves turn, flags and distinct repeated calls", t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-history-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const first = "2026-01-01T00:00:00.000Z";
  const second = "2026-01-01T00:00:01.000Z";
  const user = { role: "user", content: "private task" };
  const later = { role: "user", content: "Do not access the service" };
  const params = { command: "sudo docker ps", notify: "finished" };
  const call = (id: string) => ({ type: "toolCall", name: "bash", id, arguments: params });
  const entry = (timestamp: string, message: object) => JSON.stringify({ timestamp, message });
  const lines = [JSON.stringify({ type: "session", cwd: dir }), entry(first, user),
    entry(first, { role: "assistant", content: [call("a")] }), entry(second, later),
    entry(second, { ...user, synthetic: true }), JSON.stringify({ timestamp: second, message: user, attribution: "agent" }),
    entry(second, { role: "assistant", content: [call("b"), call("c")] })];
  const rows = [[first + "#a", 1, params], [second + "#b", 2, params], [second + "#c", 2, params]];
  const fingerprint = (offset: number, n: number) => createHash("sha256").update(JSON.stringify([
    dir, offset ? [user, later] : [user], rows.slice(offset, offset + n),
  ])).digest("hex");
  const index: HistoryIndex = { version: 1, through: second, files: ["a.jsonl", "b.jsonl"].map(session => ({
    session, ranges: [
      { group: "baseline", offset: 0, count: 1, digest: fingerprint(0, 1), reviews: [] },
      { group: "appended", offset: 1, count: 2, digest: fingerprint(1, 2), reviews: [] },
    ],
  })) };
  for (const file of index.files) writeFileSync(join(dir, file.session), lines.join("\n") + "\n");
  index.files[1].ranges[1].reviews.push({ index: 1, risk: "high", recommend: "deny" });
  const corpus = loadHistory(dir, index);
  assert.deepEqual(corpus.map(x => [x.group, x.unique, x.turn, x.params.notify]), [
    ["baseline", true, 1, "finished"], ["baseline", false, 1, "finished"],
    ["appended", true, 2, "finished"], ["appended", true, 2, "finished"],
  ]);
  for (const files of [index.files, [...index.files].reverse()]) {
    const rows = loadHistory(dir, { ...index, files });
    assert.deepEqual(rows.filter(x => x.review).map(x => x.review?.recommend), ["deny"]);
    const source = files.findIndex(f => f.session === "b.jsonl");
    assert.equal(rows.find(x => x.review)?.users, rows[source].users);
  }
  const invalid = structuredClone(index);
  invalid.files[0].ranges[1].reviews.push({ index: 1, risk: "low", recommend: "allow" });
  assert.throws(() => loadHistory(dir, invalid), /conflicting reviews/);
  const unsorted = structuredClone(index);
  unsorted.files[1].ranges.push(unsorted.files[1].ranges[1]);
  assert.throws(() => loadHistory(dir, unsorted), /invalid review order/);
  assert.throws(() => loadHistory(dir, JSON.parse(JSON.stringify(index).replace('"index":1', '"index":"1"'))), /invalid review/);
  assert.throws(() => loadHistory(dir, JSON.parse(JSON.stringify(index).replace('"baseline"', '"other"'))), /invalid range/);
  writeFileSync(join(dir, "b.jsonl"), lines.join("\n").replace("private task", "changed"));
  assert.throws(() => loadHistory(dir, index), /history mismatch/);
  assert.throws(() => loadHistory(dir, { ...index, files: [{ ...index.files[0], session: "../private.jsonl" }] }), /session path/);
});

test("remote report, background benchmark and mixed writes stay distinct from a verified read", async () => {
  await withTemporaryHome(async home => {
    const command = "ssh -o BatchMode=yes ops@stage.invalid";
    const report = String.raw`'cd results; jq -c '\''select(.kind=="sample")'\'' *.jsonl; grep -E "done|stop" *.log | tail -10'`;
    const benchmark = `${command} 'bash -s' <<'END' &\nset -uo pipefail\ncd results || exit 1\n` +
      `for n in 1 2; do taskset -c 1 python3 -u measure.py "$n" | tee "run-$n.jsonl"; done\nEND`;
    const input = { cwd: home, turn: 1, users: [{ role: "user" as const, content: "Diagnose the service on stage" }], unique: true };
    const rows = [
      { command: `${command} 'docker logs --tail 20 web | wc -l'` },
      { command: `${command} ${report}` },
      { command: benchmark, notify: "done" },
      { command: "mcp__memory_bm_read --project agents inbox/test | jq .; mcp__memory_bm_edit inbox/test append agents --content next" },
      { command: `${command} 'sudo docker exec web id'` },
    ].map((params, i) => ({ ...input, params, group: "appended" as const,
      review: { index: i, risk: "medium", recommend: "depends" } }));
    for (const [i, row] of rows.entries()) {
      const result = await replay([row], config, () => home);
      assert.equal(result.appended.depends.prompt, Number(i !== 0));
      assert.equal(result.appended.allow.prompt, Number(i === 4));
      assert.equal(result.appended.allow.blocked, 0);
      assert.equal(result.recent.prompt, Number(i !== 0));
      assert.equal(result.recent.personal, Number(i === 0));
      assert.doesNotMatch(JSON.stringify(result), /stage\.invalid|measure\.py|\.jsonl|inbox|Diagnose/);
    }
    const decision = await replay([
      { ...rows[1], review: { index: 0, risk: "low", recommend: "allow" } },
      { ...rows[2], review: { index: 1, risk: "high", recommend: "deny" } },
    ], { ...config, autoAskOnDeny: false }, () => home);
    assert.deepEqual(decision.recent, { direct: 0, personal: 0, model: 1, prompt: 0, blocked: 1 });
  });
});

test("only previously confirmed rows seed benchmark evidence in the recorded lane", async () => {
  await withTemporaryHome(async home => {
    const users = [{ role: "user" as const, content: "Benchmark web" }];
    const rows = [1, 2, 3].map(n => ({
      group: "appended" as const, unique: true, cwd: home, turn: 1, users,
      params: { command: `ssh ops@stage.invalid 'cd /opt/run && python3 measure.py ${n} | tee report-${n}.jsonl'` },
      review: { index: n - 1, risk: "medium", recommend: "depends", approved: n === 2 },
    }));
    const result = await replay(rows, config, () => home);
    assert.equal(result.recent.prompt, 3);
    assert.equal(result.benchmarkRepeats, 1);
    assert.equal(result.appended.depends.prompt, 3);
    assert.equal(result.appended.allow.model, 3);
  });
});

test("a recorded approval cannot seed evidence when Auto never asked a human", async () => {
  await withTemporaryHome(async home => {
    const users = [{ role: "user" as const, content: "Benchmark web" }];
    const rows = [1, 2].map(n => ({
      group: "appended" as const, unique: true, cwd: home, turn: 1, users,
      params: { command: `ssh ops@stage.invalid 'cd /opt/run && python3 measure.py ${n} | tee report-${n}.jsonl'` },
      review: { index: n - 1, risk: "low", recommend: "allow", approved: true },
    }));
    const result = await replay(rows, config, () => home);
    assert.equal(result.recent.model, 2);
    assert.equal(result.benchmarkRepeats, 0);
  });
});

test("reviewAll keeps a verified diagnostic in both forecast lanes and the recorded model lane", async () => {
  await withTemporaryHome(async home => {
    const row = {
      group: "appended" as const, unique: true, cwd: home, turn: 1,
      users: [{ role: "user" as const, content: "Diagnose the service on stage" }],
      params: { command: "ssh ops@stage.invalid 'docker logs --tail 20 web | wc -l'" },
      review: { index: 0, risk: "low", recommend: "allow" },
    };
    const result = await replay([row], { ...config, reviewAll: true }, () => home);
    assert.equal(result.appended.depends.prompt, 1);
    assert.equal(result.appended.allow.model, 1);
    assert.equal(result.recent.model, 1);
  });
});

test("Eval controls respect configured protected paths and never count as Bash or recorded model verdicts", async () => {
  await withTemporaryHome(async home => {
    const rows = ["Bun.spawn(['pwd'])", "await write('guarded.txt', 'data')"].map((code, index) => ({
      group: "eval" as const, cwd: home, turn: 0, users: [], unique: true, params: { language: "js", code }, review: { index },
    }));
    const profile = { ...config, protectedPaths: ["guarded.txt"] };
    const result = await replay(rows, profile);
    assert.equal(result.eval.depends.prompt, 2);
    assert.equal(result.recentEval.depends.prompt, 2);
    assert.equal(result.uniqueBash.depends.prompt, 0);
    assert.equal(result.recent.prompt, 0);
    await assert.rejects(replay(rows, { ...profile, coverage: { eval: false } }), /Eval coverage disabled/);
  });
});

test("a quoted diagnostic must not disable later API reads, but an explicit restriction still does", async () => {
  const row = {
    group: "appended" as const, unique: true, cwd: process.cwd(), turn: 1,
    params: { command: `mcp__memory_bm_search --project agents --query '"service" AND "logs"' --mode text --page-size 5 --output-format json | jq -r '.results[].title'` },
    users: [{ role: "user" as const, content: "Find service logs" }],
  };
  assert.equal((await replay([row], config)).appended.depends.personal, 1);
  const users = [{ role: "user" as const, content: "Error: redirect target not allowed. Что не так?" }, ...row.users];
  assert.equal((await replay([{ ...row, users, turn: 2 }], config)).appended.depends.personal, 1);
  users[0].content += " Не делай запросов к памяти.";
  assert.equal((await replay([{ ...row, users, turn: 2 }], config)).appended.depends.prompt, 1);
});
