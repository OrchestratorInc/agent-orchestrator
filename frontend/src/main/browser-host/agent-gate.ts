import type { createAgentCommandExecutor } from "./agent-commands";
import type { BrowserControl, Hold, HoldEnd } from "./browser-control";
import { browserError, throwIfAborted } from "./utils";

type Execute = ReturnType<typeof createAgentCommandExecutor>;
type GatedExecute = (...args: [...Parameters<Execute>, context?: { receivedAt?: number }]) => ReturnType<Execute>;

export type AgentGateHost = {
  control: BrowserControl;
  /** The agent's page as a URL safe to show it (sanitized), or "". */
  pageUrl: (sessionId: string) => string;
  /** Sanitized URLs of these tabs that are still open. */
  tabUrls: (sessionId: string, tabIds: string[]) => string[];
  /** False when nothing in the app can give this session's browser back. */
  canHold: (sessionId: string) => boolean;
  /** Opens the session's browser so a person has a page to act on. */
  prepare: (sessionId: string, signal?: AbortSignal) => Promise<void>;
  maxWaitMs: number;
};

// Commands that touch no page: they work whoever has control.
const UNGATED = new Set(["__destroy-session", "profile", "app-highlight"]);
// A shell command (`ao browser click`) waits less: shells cut tools off at about two minutes.
const SHELL_WAIT_MS = 90_000;
export const HANDOFF_REASON_MAX = 300;

/**
 * Every agent command passes here. A person taking over stops the one running;
 * it and any later one wait for the browser to come back, then tell the agent
 * what happened. Nothing resumes on a page that changed under it.
 * `browser_run` gets a result with a trusted `notice` (not an error): it was
 * interrupted, not broken. Other actions fail with a code.
 */
export function gateAgentCommands(execute: Execute, host: AgentGateHost): GatedExecute {
  const { control, pageUrl } = host;
  return async (sessionId, action, args = {}, signal, context) => {
    if (UNGATED.has(action)) return execute(sessionId, action, args, signal);
    const missed = control.hold(sessionId) ? undefined : control.claimReturn(sessionId, context?.receivedAt);
    if (missed) {
      const notice = `The user took over the browser for ${Math.round((missed.endedAt - missed.since) / 1000)} s and gave it back. This command did not run. ${AFTER_RETURN}`;
      if (action === "run") return runNotice("interrupted", notice, pages("", pageUrl(sessionId), host.tabUrls(sessionId, missed.touched)));
      throw browserError("BROWSER_USER_TOOK_OVER", notice);
    }
    if (action === "run" && args.handoff !== undefined) return handOff(host, sessionId, args, signal);
    const taken = control.agentSignal(sessionId);
    const started = !taken.aborted;
    let from = pageUrl(sessionId);
    taken.addEventListener("abort", () => { from = pageUrl(sessionId); }, { once: true });
    if (started) {
      const both = signal ? AbortSignal.any([signal, taken]) : taken;
      try {
        const result = await execute(sessionId, action, args, both);
        if (!taken.aborted) return result;
      } catch (error) {
        if (!taken.aborted) throw error;
      }
    }
    throwIfAborted(signal);
    const hold = control.hold(sessionId);
    const isRun = action === "run";
    const end = hold ? await waitFor(hold, isRun ? host.maxWaitMs : Math.min(host.maxWaitMs, SHELL_WAIT_MS), signal) : "returned";
    if (end === "held") {
      if (isRun) return runNotice("held", STILL_HELD);
      throw browserError("BROWSER_USER_HAS_CONTROL", STILL_HELD);
    }
    const touched = host.tabUrls(sessionId, control.claimReturn(sessionId)?.touched ?? []);
    const to = pageUrl(sessionId);
    const notice =
      `The user took over the browser${hold ? ` for ${seconds(hold)} s` : ""} and gave it back. ` +
      (started ? "This command was stopped partway; what it already did stays done. " : "This command did not run. ") +
      AFTER_RETURN;
    if (isRun) return runNotice("interrupted", notice, pages(from, to, touched));
    throw browserError("BROWSER_USER_TOOK_OVER", from === to ? notice : `${notice} The page went from ${from} to ${to}.`);
  };
}

const STILL_HELD = "The user still has control of the browser. End your turn; they will tell you when to go on.";
const AFTER_RETURN = "Take a fresh snapshot of every page the user worked in, not only your last tab, before you act. Keep what the user changed; ask if it conflicts with the task.";

async function handOff(host: AgentGateHost, sessionId: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const reason = handoffReason(args.handoff);
  if (!reason) throw browserError("INVALID_ARGUMENT", `handoff must be text of 1 to ${HANDOFF_REASON_MAX} characters`);
  if (args.code !== undefined || args.reset !== undefined)
    throw browserError("INVALID_ARGUMENT", "handoff cannot be combined with code or reset");
  if (!host.canHold(sessionId))
    throw browserError("INVALID_ARGUMENT", "This session has no chat composer to hand the browser back from. Ask the user in your reply instead.");
  await host.prepare(sessionId, signal);
  throwIfAborted(signal);
  const from = host.pageUrl(sessionId);
  const hold = host.control.take(sessionId, reason);
  const end = await waitFor(hold, host.maxWaitMs, signal);
  if (end === "held") return runNotice("held", STILL_HELD);
  const touched = host.tabUrls(sessionId, host.control.claimReturn(sessionId)?.touched ?? []);
  return runNotice("returned", `The user finished in the browser after ${seconds(hold)} s and handed it back. ${AFTER_RETURN}`, pages(from, host.pageUrl(sessionId), touched));
}

/** Plain, bounded text: no control characters, no newlines. "" when unusable. */
export function handoffReason(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
  return [...text].length <= HANDOFF_REASON_MAX ? text : "";
}

function runNotice(userControl: "interrupted" | "returned" | "held", notice: string, output = ""): unknown {
  // `output` is page-derived (URLs) and stays inside the untrusted fence; `notice` is ours.
  return { ok: true, output, logs: [], truncated: false, durationMs: 0, untrustedExternalContent: true, userControl, notice };
}

function pages(from: string, to: string, touched: string[] = []): string {
  const lines = !to ? [] : from && from !== to ? [`Page before: ${from}`, `Page now: ${to}`] : [`Page now: ${to}`];
  for (const url of new Set(touched)) lines.push(`Page the user worked in: ${url}`);
  return lines.join("\n");
}

const seconds = (hold: Hold): number => Math.round((Date.now() - hold.since) / 1000);

/** How the hold ended, or "held" after `ms`. Throws when the command is canceled (Stop) or the browser closed. */
async function waitFor(hold: Hold, ms: number, signal?: AbortSignal): Promise<HoldEnd | "held"> {
  const over = Promise.withResolvers<"held">();
  const timer = setTimeout(() => over.resolve("held"), ms);
  const cancel = () => over.resolve("held");
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const end = await Promise.race([hold.ended, over.promise]);
    throwIfAborted(signal);
    if (end === "closed") throw browserError("BROWSER_SESSION_ENDED", "The browser closed while the user had control.");
    return end;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
