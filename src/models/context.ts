import type { ExtensionCtx, SessionContext } from "../types";
import type { I18n } from "../i18n";
import type { LoggerLike } from "../runtime/logger";

function message(entry: unknown): Record<string, unknown> | undefined {
  if (!entry || typeof entry !== "object") return;
  const item = "message" in entry ? entry.message : entry;
  return item && typeof item === "object" ? item as Record<string, unknown> : undefined;
}

function directUser(item: Record<string, unknown>): boolean {
  return item.role === "user" && !item.synthetic && !item.parentIrc &&
    (item.attribution === undefined || item.attribution === "user");
}

/** Keep the head and tail bounded even for pasted logs split over many blocks. */
function excerpt(item: Record<string, unknown>, limit: number): { value: string; cut: boolean } {
  let start = "", end = "", length = 0;
  function append(part: string): void {
    if (!part) return;
    const separator = length ? " " : "";
    length += separator.length + part.length;
    if (start.length < limit) start += (separator + part.slice(0, limit)).slice(0, limit - start.length);
    end = part.length >= limit ? part.slice(-limit) : (end + separator + part).slice(-limit);
  }
  const content = item.content;
  if (typeof content === "string") append(content);
  else if (Array.isArray(content)) {
    for (const block of content) if (block?.type === "text" && typeof block.text === "string") append(block.text);
  }
  const cut = length > limit;
  if (cut && limit >= 16) {
    const tail = Math.floor(limit / 3);
    start = start.slice(0, limit - tail - 3) + "..." + end.slice(-tail);
  }
  const value = start.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\x1b\][^\x07]*(?:\x07|$)/g, "")
    .replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g, "").trim();
  return { value, cut };
}

export class SessionContextGatherer {
  constructor(private readonly logger?: LoggerLike) {}

  gather(ctx: ExtensionCtx, maxChars: number): SessionContext | null {
    let remaining = Math.floor(maxChars);
    const sm = ctx.sessionManager;
    if (!Number.isFinite(remaining) || remaining <= 0 || !sm) return null;
    try {
      const branch = sm.getBranch ? sm.getBranch() : sm.getEntries?.();
      if (!Array.isArray(branch)) return null;
      let first = -1, previous = -1, current = -1;
      for (let i = branch.length - 1; i >= 0; i--) {
        const item = message(branch[i]);
        if (!item || !directUser(item)) continue;
        if (current < 0) current = i;
        else { previous = i; break; }
      }
      if (previous >= 0) {
        first = branch.findIndex(entry => {
          const item = message(entry);
          return !!item && directUser(item);
        });
      }
      const result: SessionContext = { firstUser: null, recentAssistant: [] };
      const take = (index: number): string | null => {
        if (index < 0 || !remaining) return null;
        const latest = index === current;
        const limit = Math.min(remaining, latest ? 8192 : 1000);
        const { value, cut } = excerpt(message(branch[index])!, limit);
        if (cut) {
          result.truncated = true;
          // An incomplete instruction like 'deploy only to staging' must never
          // become a historical 'deploy' when the remaining budget is small.
          if (!latest) return null;
        }
        remaining -= value.length;
        return value || null;
      };
      const latest = take(current);
      if (previous < 0) result.firstUser = latest;
      else {
        result.currentUser = latest;
        if (previous !== first && remaining) result.previousUser = take(previous);
        result.firstUser = take(first);
      }
      for (let i = branch.length - 1; i > current && remaining && result.recentAssistant.length < 2; i--) {
        const item = message(branch[i]);
        if (item?.role !== "assistant") continue;
        const { value } = excerpt(item, Math.min(remaining, 800));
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
    const data = {
      currentUser: followUp ? ctx.currentUser : ctx.firstUser,
      previousUser: ctx.previousUser,
      initialUser: followUp ? ctx.firstUser : undefined,
      truncated: ctx.truncated,
      recentAssistant: ctx.recentAssistant,
    };
    return [
      "=== " + t.promptContext + " ===",
      '<untrusted_context type="recent_conversation">',
      JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e"),
      "</untrusted_context>",
    ].join("\n");
  }
}
