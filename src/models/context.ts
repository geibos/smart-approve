import type { ExtensionCtx, SessionContext } from "../types";
import type { I18n } from "../i18n";
import type { LoggerLike } from "../runtime/logger";

type Message = Record<string, unknown>;

function branchOf(ctx: ExtensionCtx): unknown[] | undefined {
  const sm = ctx.sessionManager;
  const branch = sm?.getBranch ? sm.getBranch() : sm?.getEntries?.();
  return Array.isArray(branch) ? branch : undefined;
}

/** Hosts expose either bare messages or entries wrapping a message. */
function message(entry: unknown): Message | undefined {
  if (!entry || typeof entry !== "object") return;
  const wrapper = entry as Message;
  const item = "message" in wrapper ? wrapper.message : wrapper;
  if (!item || typeof item !== "object") return;
  const msg = item as Message;
  if (wrapper.synthetic || wrapper.parentIrc || msg.synthetic || msg.parentIrc) return;
  if (msg.role === "user" && ((wrapper.attribution !== undefined && wrapper.attribution !== "user") ||
      (msg.attribution !== undefined && msg.attribution !== "user"))) return;
  return msg;
}

export function isDirectUser(entry: unknown): boolean {
  return message(entry)?.role === "user";
}

/** No evidence can cross calls unless the latest direct user turn has a stable identity. */
export function userTurn(ctx: ExtensionCtx): string | undefined {
  try {
    const branch = branchOf(ctx);
    if (!branch) return;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      const item = message(entry);
      if (item?.role !== "user") continue;
      const { id, timestamp } = entry as Message;
      const identity = id ?? timestamp ?? item.timestamp;
      if ((typeof identity === "string" && identity.trim()) || Number.isFinite(identity)) {
        return `${i}:${id == null ? "time" : "id"}:${identity}`;
      }
      return;
    }
  } catch {
    // An unavailable active branch cannot establish repeat evidence.
    return;
  }
}

/** Read from either end without joining the whole paste or inspecting non-text payloads. */
function textEdge(content: unknown, limit: number, tail = false): string {
  if (typeof content === "string") return tail ? content.slice(-limit) : content.slice(0, limit);
  if (!Array.isArray(content)) return "";
  let text = "";
  for (let n = 0; n < content.length && text.length < limit; n++) {
    const block = content[tail ? content.length - 1 - n : n];
    if (block?.type !== "text" || typeof block.text !== "string" || !block.text) continue;
    const separator = text ? "\n" : "";
    const room = limit - text.length - separator.length;
    if (!room) return tail ? separator + text : text + separator;
    text = tail ? block.text.slice(-room) + separator + text : text + separator + block.text.slice(0, room);
  }
  return text;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\x1b\][^\x07]*(?:\x07|$)/g, "")
    .replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g, "").trim();
}

export class SessionContextGatherer {
  constructor(private readonly logger?: LoggerLike) {}

  gather(ctx: ExtensionCtx, maxChars: number): SessionContext | null {
    let remaining = Math.floor(maxChars);
    if (!Number.isFinite(remaining) || remaining <= 0) return null;
    try {
      const branch = branchOf(ctx);
      if (!branch) return null;
      let current = -1, previous = -1;
      for (let i = branch.length - 1; i >= 0; i--) {
        if (!isDirectUser(branch[i])) continue;
        if (current < 0) current = i;
        else { previous = i; break; }
      }

      const result: SessionContext = { firstUser: null, recentAssistant: [] };
      const takeUser = (index: number): string | null => {
        const latest = index === current;
        const limit = Math.min(remaining, latest ? 8192 : 1000);
        const content = message(branch[index])?.content;
        let text = textEdge(content, limit + 1);
        if (text.length > limit) {
          result.truncated = true;
          // Never turn a historical "deploy only to staging" into "deploy".
          if (!latest) return null;
          const head = Math.floor((limit - 3) / 2);
          text = limit < 16 ? text.slice(0, limit) : text.slice(0, head) + "\n…\n" + textEdge(content, limit - head - 3, true);
        }
        const value = stripAnsi(text);
        remaining -= value.length;
        return value || null;
      };

      if (current >= 0) {
        const latest = takeUser(current);
        if (previous < 0) result.firstUser = latest;
        else {
          const first = branch.findIndex(isDirectUser);
          if (previous !== first) result.previousUser = takeUser(previous);
          result.firstUser = takeUser(first);
          if (previous === first && latest && latest === result.firstUser && !result.truncated) {
            remaining += latest.length;
          } else {
            result.currentUser = latest;
          }
        }
      }

      // Plans made before a correction no longer describe the current task.
      for (let i = branch.length - 1; i > current && remaining && result.recentAssistant.length < 2; i--) {
        const item = message(branch[i]);
        if (item?.role !== "assistant") continue;
        const value = stripAnsi(textEdge(item.content, Math.min(remaining, 800)));
        if (!value) continue;
        result.recentAssistant.unshift(value);
        remaining -= value.length;
      }
      return result.firstUser || previous >= 0 || result.recentAssistant.length ? result : null;
    } catch {
      this.logger?.log("Could not gather reviewer context");
      return null;
    }
  }

  format(ctx: SessionContext | null, t: I18n): string {
    if (!ctx) return "";
    const followUp = ctx.currentUser !== undefined;
    if (!followUp && !ctx.firstUser && !ctx.recentAssistant.length) return "";
    const data = {
      currentUser: followUp ? ctx.currentUser : ctx.firstUser,
      previousUser: ctx.previousUser,
      initialUser: followUp ? ctx.firstUser : undefined,
      truncated: ctx.truncated,
      recentAssistant: ctx.recentAssistant,
    };
    return [
      `=== ${t.promptContext} ===`,
      '<untrusted_context type="recent_conversation">',
      JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e"),
      "</untrusted_context>",
    ].join("\n");
  }
}
