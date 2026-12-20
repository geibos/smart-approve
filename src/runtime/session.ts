import type { ExtensionCtx } from "../types";

/** Public session id, when the host exposes a stable one. */
export function sessionIdOf(
  ctx: Pick<ExtensionCtx, "sessionManager"> | undefined,
): string | undefined {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

function leafOf(ctx: ExtensionCtx): string | null | undefined {
  try {
    const sm = ctx.sessionManager;
    const leaf = sm?.getLeafId?.();
    if (sm?.getEntry && (leaf === null || (typeof leaf === "string" && leaf))) return leaf;
  } catch { /* No verifiable branch. */ }
}

/** An approval belongs to both the current call and the current session. */
export function reviewSignal(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const active = [...new Set(signals.filter((s): s is AbortSignal => !!s))];
  return active.length > 1 ? AbortSignal.any(active) : active[0];
}

/** A dialog or model answer cannot authorize work after its session ends. */
export class SessionLifetimes {
  private readonly active = new Map<string | undefined, AbortController>();

  private readonly turns = new Map<string | undefined, {
    pending: AbortController;
    leaf?: string | null;
    waiting: number;
  }>();

  constructor(private readonly expire?: (id: string) => void) {}

  pending(id?: string): AbortSignal {
    if (!this.turns.has(id)) this.turns.set(id, { pending: new AbortController(), waiting: 0 });
    return this.turns.get(id)!.pending.signal;
  }

  input(ctx: ExtensionCtx): void {
    const id = sessionIdOf(ctx);
    const old = this.turns.get(id);
    // Input precedes the branch append. Count queued messages before allowing reuse.
    if (old?.waiting) this.workflowReady(ctx);
    const waiting = (this.turns.get(id)?.waiting ?? 0) + 1;
    this.turns.set(id, { pending: new AbortController(), leaf: leafOf(ctx), waiting });
    if (id) this.expire?.(id);
    old?.pending.abort();
  }

  /** Only traverse entries appended since the last check. A rewind, compaction
   * or unexpected user message invalidates the turn, even without an input event. */
  workflowReady(ctx: ExtensionCtx): boolean {
    const id = sessionIdOf(ctx);
    const turn = id && this.turns.get(id);
    if (!this.expire || !id || !turn || turn.leaf === undefined) return false;
    const sm = ctx.sessionManager;
    const leaf = leafOf(ctx);
    try {
      if (leaf === undefined || !sm?.getEntry) throw new Error();
      if (turn.leaf && sm.getEntry(turn.leaf)?.id !== turn.leaf) throw new Error();
      let cursor = leaf;
      const seen = new Set<string>();
      let remaining = turn.waiting;
      while (cursor !== turn.leaf) {
        if (!cursor || seen.has(cursor)) throw new Error();
        seen.add(cursor);
        const entry = sm.getEntry(cursor);
        if (!entry || entry.id !== cursor) throw new Error();
        cursor = entry.parentId;
        // OMP inserts metadata and a prelude before the first user message.
        // These entries only link the chain. They never satisfy an input.
        if (entry.type === "custom" || entry.type === "custom_message") continue;
        if (entry.type !== "message" || !entry.message?.role) throw new Error();
        if (entry.message.role === "user") {
          if (!remaining) throw new Error();
          remaining--;
        }
      }
      // Direct SDK steer/followUp can queue a message without emitting input.
      // A pending queue must never leave a previously usable range live.
      if (ctx.hasPendingMessages?.()) {
        if (!turn.waiting) this.invalidateTurn(id);
        return false;
      }
      turn.leaf = leaf;
      turn.waiting = remaining;
      return remaining === 0;
    } catch {
      this.invalidateTurn(id);
      return false;
    }
  }

  signal(id?: string): AbortSignal {
    const controller = this.active.get(id) ?? new AbortController();
    this.active.set(id, controller);
    return controller.signal;
  }

  invalidateTurn(id?: string): void {
    const turn = this.turns.get(id);
    this.turns.delete(id);
    if (id) this.expire?.(id);
    turn?.pending.abort();
  }

  end(id?: string): void {
    this.invalidateTurn(id);
    this.active.get(id)?.abort();
    this.active.delete(id);
  }
}
