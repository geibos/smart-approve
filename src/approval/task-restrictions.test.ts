import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionContext } from "../types";
import { needsTaskReview } from "./task-restrictions";

const diagnostic = "Error: redirect target not allowed. Что не так?";
const task = (firstUser: string | null): SessionContext => ({ firstUser, recentAssistant: [] });

test("diagnostic spans and observations are not instructions to avoid a tool", () => {
  for (const text of [
    diagnostic,
    "... redirect target not allowed: https://example.invalid resolves to 10.0.0.1 ...\n\nчто не так?",
    "Fetch failed: redirect target not allowed: api.example.invalid resolves to 192.0.2.1\n\nчто не так?",
    "Почему не работает?", "Сервис не отвечает и не запускается", "Не удалось подключиться к серверу",
    "Не могу подключиться, нет соединения", "Файл не найден. Проверь путь",
    "Проверь ошибку `command not found`", "HTTP 404 Not Found", "405 Method Not Allowed",
    "ssh: Could not resolve hostname node", "Could not connect: No route to host",
    "Cannot connect to the Docker daemon", "I can't connect to the server", "Сервер не доступен",
    "No such file or directory", "Why does it not work?", "The service is not responding",
  ]) assert.equal(needsTaskReview(task(text)), false, text);
});

test("a diagnostic never excuses other instructions, even on the same line or inside quotes", () => {
  for (const text of [
    `Не подключайся к серверу. ${diagnostic}`, `${diagnostic} Без SSH`,
    "Ошибка: не используй sudo", "Error: not allowed to contact GitLab", "Error: SSH not allowed",
    "Redirect target not allowed: api.example.invalid", "Do not connect; redirect target not allowed: api.example.invalid resolves to 192.0.2.1",
    "Error: redirect target not allowed to do this", "`Error: not found; do not retry`",
    "404 not found — local files only", "No SSH. Connection refused", "Почему не работает? Не работай на проде",
    "Сервис не отвечает, доступ запрещён", "Смотри только локальные логи", "Отмени проверку", "Стоп",
    "Don't connect", "Don’t use SSH", "Never contact GitLab", "Avoid network calls", "Stop",
    "Not sure", "Нет", "Не надо", "You cannot connect to the server", "Error: do not connect",
    "Error: cannot use SSH", "Error: not found; you must not use the network",
    "I approve reading local files, not running SSH commands", "Not working on production, please",
    "Read the diagnostics, not working credentials", "Not allowed to make requests",
  ]) assert.equal(needsTaskReview(task(text)), true, text);
});

test("a follow-up cannot cancel a restriction in any retained user turn", () => {
  const followUp = { ...task(diagnostic), currentUser: "Продолжай", recentAssistant: ["SSH allowed"] };
  assert.equal(needsTaskReview(followUp), false);
  assert.equal(needsTaskReview({ ...followUp, firstUser: "Без SSH", previousUser: diagnostic }), true);
  assert.equal(needsTaskReview({ ...followUp, previousUser: "Do not connect" }), true);
  assert.equal(needsTaskReview({ ...followUp, currentUser: "Только локально" }), true);
});

test("incomplete user evidence requires review regardless of an assistant plan", () => {
  const initial = { ...task("Check logs"), recentAssistant: ["I can inspect the server"] };
  assert.equal(needsTaskReview(null), true);
  for (const context of [
    task(null), task("  "), task("..."), { ...initial, currentUser: null }, { ...initial, currentUser: " " },
    { ...initial, firstUser: null, currentUser: "Continue" }, { ...initial, previousUser: null, currentUser: "Continue" },
    { ...initial, truncated: true }, task("a".repeat(9000)),
  ] satisfies SessionContext[]) assert.equal(needsTaskReview(context), true);
});
