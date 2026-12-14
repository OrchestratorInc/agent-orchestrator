import { randomUUID } from "node:crypto";

/** How a hold ended: the person gave the browser back, or its session closed. */
export type HoldEnd = "returned" | "closed";

export type Hold = {
  id: string;
  since: number;
  /** The agent's reason when it asked for the handoff; absent when the person took over. */
  reason?: string;
  /** Tabs the person pressed or typed in during this hold: IDs only. */
  touched: Set<string>;
  ended: Promise<HoldEnd>;
};

/** A hold the person gave back. `reported` once an agent command was told about it. */
export type ReturnedHold = { since: number; endedAt: number; touched: string[]; reported: boolean };

export type BrowserControl = ReturnType<typeof createBrowserControl>;

/**
 * Who has each session's browser. The only copy of that fact; the app shows
 * what `onChange` sends. `fresh` is true once, when a hold starts.
 */
export function createBrowserControl(onChange: (sessionId: string, fresh: boolean) => void) {
  const holds = new Map<string, Hold & { end: (how: HoldEnd) => void }>();
  const agentTurns = new Map<string, AbortController>();
  const lastHolds = new Map<string, ReturnedHold>();
  const agentTurn = (sessionId: string): AbortController => {
    const turn = agentTurns.get(sessionId) ?? new AbortController();
    agentTurns.set(sessionId, turn);
    return turn;
  };
  const end = (sessionId: string, how: HoldEnd, holdId?: string): void => {
    const hold = holds.get(sessionId);
    // A Give back from an older hold (a stale click or IPC) never ends a newer one.
    if (!hold || (holdId !== undefined && holdId !== hold.id)) return;
    holds.delete(sessionId);
    agentTurns.delete(sessionId);
    if (how === "returned") lastHolds.set(sessionId, { since: hold.since, endedAt: Date.now(), touched: [...hold.touched], reported: false });
    else lastHolds.delete(sessionId);
    hold.end(how);
    onChange(sessionId, false);
  };
  return {
    hold: (sessionId: string): Hold | undefined => holds.get(sessionId),
    /**
     * The returned hold a command must not run past: one that ended after the
     * command was sent, or one no agent command has heard about yet. Marks it reported.
     */
    claimReturn: (sessionId: string, receivedAt?: number): ReturnedHold | undefined => {
      const last = lastHolds.get(sessionId);
      if (!last || (last.reported && (receivedAt === undefined || last.endedAt < receivedAt))) return undefined;
      const claimed = { ...last };
      last.reported = true;
      return claimed;
    },
    /** Records that the person used `tabId` during the current hold. */
    touch: (sessionId: string, tabId: string): void => {
      holds.get(sessionId)?.touched.add(tabId);
    },
    /** Aborts when a person takes over; already aborted while they have control. */
    agentSignal: (sessionId: string): AbortSignal => agentTurn(sessionId).signal,
    /** Gives the browser to the person. A second take keeps the first hold (and its reason). */
    take(sessionId: string, reason?: string): Hold {
      const current = holds.get(sessionId);
      if (current) return current;
      const { promise: ended, resolve } = Promise.withResolvers<HoldEnd>();
      const hold = { id: randomUUID(), since: Date.now(), ...(reason ? { reason } : {}), touched: new Set<string>(), ended, end: resolve };
      holds.set(sessionId, hold);
      agentTurn(sessionId).abort();
      onChange(sessionId, true);
      return hold;
    },
    /** The person gives the browser back. With `holdId`, only that hold ends. */
    giveBack: (sessionId: string, holdId?: string): void => end(sessionId, "returned", holdId),
    /** The session's browser closed: anyone waiting stops waiting. */
    close: (sessionId: string): void => end(sessionId, "closed"),
  };
}
