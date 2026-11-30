import type { WebContents } from "electron";

// Waiting for the agent's page to settle after an action, and before a
// snapshot, so that agents do not add waits of their own.

export const PAGE_SETTLE = {
  // How often the page is checked while waiting.
  pollMs: 50,
  // How long the DOM must go without changing to count as settled.
  quietMs: 150,
  // How long an action may take to show any effect before it counts as
  // having none that can be seen.
  effectMs: 500,
  // The longest an action waits, and a snapshot of a page that is not loading.
  capMs: 1_000,
  // The longest a snapshot waits while the page is loading: a navigation
  // still waiting for its server, or a document still being parsed.
  loadingCapMs: 5_000,
  // A page that a dialog blocks never answers: each check gives up after this.
  probeTimeoutMs: 250,
};

export type PageSettleLimits = typeof PAGE_SETTLE;

// Isolated world the page watcher runs in: page scripts cannot see it.
export const PAGE_ACTIVITY_WORLD_ID = 1014;

// Installs a watcher once per document and reports how many DOM changes it
// has seen, how long the DOM has been quiet, and whether the document is
// still being parsed. Inline style changes do not count: animations rewrite
// them every frame. A watcher nobody has asked for a minute stops itself.
export const PAGE_ACTIVITY_SCRIPT = `(() => {
  let state = globalThis.__aoPageActivity;
  if (!state) {
    state = { changes: 0, last: performance.now(), asked: performance.now() };
    const observer = new MutationObserver((records) => {
      if (performance.now() - state.asked > 60000) {
        observer.disconnect();
        delete globalThis.__aoPageActivity;
        return;
      }
      if (records.every((record) => record.type === "attributes" && record.attributeName === "style")) return;
      state.changes += 1;
      state.last = performance.now();
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    globalThis.__aoPageActivity = state;
  }
  state.asked = performance.now();
  return {
    changes: state.changes,
    quietMs: Math.round(performance.now() - state.last),
    loading: document.readyState === "loading",
  };
})()`;

export type PageActivity = { changes: number; quietMs: number; loading: boolean };

export type SettleContents = Pick<WebContents, "executeJavaScriptInIsolatedWorld"> & {
  isWaitingForResponse?: () => boolean;
};

// The agent's page as it is right now: which tab, which document in it.
export type SettlePage = { tabId: string; document: number; contents: SettleContents };

// The page's activity before an action, which the wait after it compares with.
export type PageWatch = { tabId: string; document: number; changes: number };

export type PageSettle = {
  waitedMs: number;
  // Set when the wait stopped at its cap: a navigation was still waiting for
  // its server, the document was still being parsed, or the page kept
  // changing (or stopped answering).
  busy?: "navigation" | "loading" | "changing";
};

// The watcher's report, or undefined when the page cannot answer in time (a
// dialog blocks it, it is between documents) or cannot be watched at all.
export async function readPageActivity(
  contents: SettleContents,
  timeoutMs: number = PAGE_SETTLE.probeTimeoutMs,
): Promise<PageActivity | undefined> {
  if (typeof contents.executeJavaScriptInIsolatedWorld !== "function") return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const probe = Promise.resolve(
      contents.executeJavaScriptInIsolatedWorld(PAGE_ACTIVITY_WORLD_ID, [{ code: PAGE_ACTIVITY_SCRIPT }]),
    );
    // A probe that loses the race must not reject unhandled later.
    probe.catch(() => undefined);
    const result: unknown = await Promise.race([
      probe,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
    return isPageActivity(result) ? result : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isPageActivity(value: unknown): value is PageActivity {
  if (!value || typeof value !== "object") return false;
  const { changes, quietMs, loading } = value as Record<string, unknown>;
  return typeof changes === "number" && typeof quietMs === "number" && typeof loading === "boolean";
}

// What the wait after an action compares with, read right before it.
// Undefined when the page cannot be watched, or is between documents.
export async function watchPage(page: SettlePage, limits: PageSettleLimits = PAGE_SETTLE): Promise<PageWatch | undefined> {
  if (page.contents.isWaitingForResponse?.() === true) return undefined;
  const activity = await readPageActivity(page.contents, limits.probeTimeoutMs);
  return activity ? { tabId: page.tabId, document: page.document, changes: activity.changes } : undefined;
}

// Waits briefly for the agent's page to settle: no navigation waiting for its
// server, the document parsed, and the DOM quiet for `quietMs`.
//
// After an action (`after`), the quiet counts only from the end of the
// action, and a page that shows no sign of the action within `effectMs`
// counts as settled. `evident` actions (fill, select, check) are their own
// effect: their value changes without changing the DOM.
//
// It gives up at `capMs`, or at `loadingCapMs` while the page is loading. A
// snapshot does not wait for a page that cannot be watched at all.
export async function settlePage(
  current: () => SettlePage,
  options: {
    after?: { watch: PageWatch; evident: boolean };
    capMs: number;
    loadingCapMs: number;
    pause: (ms: number) => Promise<void>;
    now?: () => number;
    limits?: PageSettleLimits;
  },
): Promise<PageSettle> {
  const { after, capMs, loadingCapMs, pause } = options;
  const now = options.now ?? Date.now;
  const limits = options.limits ?? PAGE_SETTLE;
  const started = now();
  let answered = false;
  for (;;) {
    const page = current();
    const navigating = page.contents.isWaitingForResponse?.() === true;
    const activity = navigating ? undefined : await readPageActivity(page.contents, limits.probeTimeoutMs);
    const waitedMs = now() - started;
    if (activity) {
      answered = true;
      if (!activity.loading) {
        if (!after) {
          if (activity.quietMs >= limits.quietMs) return { waitedMs };
        } else {
          const moved = page.tabId !== after.watch.tabId || page.document !== after.watch.document;
          const reacted = after.evident || moved || activity.changes !== after.watch.changes;
          if (reacted ? Math.min(activity.quietMs, waitedMs) >= limits.quietMs : waitedMs >= limits.effectMs)
            return { waitedMs };
        }
      }
    } else if (!navigating && !answered && !after) {
      return { waitedMs };
    }
    const loading = navigating || activity?.loading === true;
    if (waitedMs >= (loading ? loadingCapMs : capMs))
      return { waitedMs, busy: navigating ? "navigation" : loading ? "loading" : "changing" };
    await pause(limits.pollMs);
  }
}
