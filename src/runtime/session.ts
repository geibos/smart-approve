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

function appendedUser(ctx: ExtensionCtx, previous: string | null, leaf: string | null): boolean {
  const sm = ctx.sessionManager;
  if (!sm?.getEntry || (previous && sm.getEntry(previous)?.id !== previous)) throw new Error();
  let cursor = leaf;
  const seen = new Set<string>();
  let linked = false;
  while (cursor !== previous) {
    if (!cursor || seen.has(cursor)) throw new Error();
    seen.add(cursor);
    const entry = sm.getEntry(cursor);
    if (!entry || entry.id !== cursor) throw new Error();
    cursor = entry.parentId;
    // OMP inserts metadata and a prelude before the first user message.
    // These entries only link the chain. They never satisfy an input.
    if (entry.type === "custom" || entry.type === "custom_message") continue;
    if (entry.type !== "message" || !entry.message?.role) throw new Error();
    if (entry.message.role === "user") linked = true;
  }
  return linked;
}

// Each in-flight decision has its own cursor, even when no input hook ran.
// Hosts without branch access still have cancellation and queue checks.
export function watchReviewHistory(ctx: ExtensionCtx): () => boolean {
  let previous = leafOf(ctx);
  return () => {
    if (previous === undefined) return false;
    const leaf = leafOf(ctx);
    if (leaf === previous) return false;
    try {
      if (leaf === undefined || appendedUser(ctx, previous, leaf)) return true;
      previous = leaf;
      return false;
    } catch {
      return true;
    }
  };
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
    ready: boolean;
  }>();

  constructor(private readonly expire?: (id: string) => void) {}

  pending(id?: string): AbortSignal {
    if (!this.turns.has(id)) this.turns.set(id, { pending: new AbortController(), ready: false });
    return this.turns.get(id)!.pending.signal;
  }

  input(ctx: ExtensionCtx): void {
    const id = sessionIdOf(ctx);
    const old = this.turns.get(id);
    // An input may be withdrawn or coalesced. Never count expected deliveries.
    this.turns.set(id, { pending: new AbortController(), leaf: leafOf(ctx), ready: false });
    if (id) this.expire?.(id);
    old?.pending.abort();
  }

  /** Only traverse entries appended since the last check. A rewind, compaction
   * or unexpected user message invalidates the turn, even without an input event. */
  workflowReady(ctx: ExtensionCtx): boolean {
    const id = sessionIdOf(ctx);
    const turn = id && this.turns.get(id);
    if (!this.expire || !id || !turn || turn.leaf === undefined) return false;
    const leaf = leafOf(ctx);
    try {
      if (leaf === undefined) throw new Error();
      // The host owns queue state. A missing signal cannot establish an empty queue.
      if (ctx.hasPendingMessages?.() !== false) {
        if (turn.ready) this.invalidateTurn(id);
        return false;
      }
      const linked = appendedUser(ctx, turn.leaf, leaf);
      if (turn.ready && linked) throw new Error();
      turn.leaf = leaf;
      turn.ready ||= linked;
      return turn.ready;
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

  // SDK calls can deliver a user message without a preceding input event.
  // Cancel older work, but do not turn delivery itself into a new permission.
  delivered(id?: string): void {
    const turn = this.turns.get(id);
    if (!turn || turn.ready) return this.invalidateTurn(id);
    const old = turn.pending;
    turn.pending = new AbortController();
    old.abort();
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
