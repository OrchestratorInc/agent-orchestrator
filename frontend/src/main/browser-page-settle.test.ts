// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  PAGE_ACTIVITY_SCRIPT,
  PAGE_SETTLE,
  type PageActivity,
  type SettlePage,
  readPageActivity,
  settlePage,
  watchPage,
} from "./browser-page-settle";

// A page on a fake clock: DOM changes at the given times, a document that
// parses until `parsedAt`, a navigation that starts at `navigatesAt` (0 by
// default) and waits for its server until `respondsAt`, and an optional new
// document committed at `newDocumentAt`.
function fakePage(page: {
  changesAt?: number[];
  parsedAt?: number;
  navigatesAt?: number;
  respondsAt?: number;
  newDocumentAt?: number;
  newDocumentChangesAt?: number[];
  unwatchable?: boolean;
}) {
  let now = 0;
  const activity = (): PageActivity => {
    const fresh = page.newDocumentAt !== undefined && now >= page.newDocumentAt;
    const start = fresh ? page.newDocumentAt! : -10_000;
    const changes = (fresh ? (page.newDocumentChangesAt ?? []) : (page.changesAt ?? [])).filter((at) => at <= now);
    const last = changes.length ? Math.max(...changes) : start;
    return { changes: changes.length, quietMs: now - last, loading: page.parsedAt !== undefined && now < page.parsedAt };
  };
  const contents = {
    ...(page.unwatchable ? {} : { executeJavaScriptInIsolatedWorld: async () => activity() }),
    isWaitingForResponse: () =>
      page.respondsAt !== undefined && now >= (page.navigatesAt ?? 0) && now < page.respondsAt,
  } as unknown as SettlePage["contents"];
  const current = (): SettlePage => ({
    tabId: "tab-1",
    document: page.newDocumentAt !== undefined && now >= page.newDocumentAt ? 2 : 1,
    contents,
  });
  const clock = {
    now: () => now,
    pause: async (ms: number) => {
      now += ms;
    },
  };
  return { current, clock, activity, advance: (ms: number) => (now += ms) };
}

const forSnapshot = { capMs: PAGE_SETTLE.capMs, loadingCapMs: PAGE_SETTLE.loadingCapMs };
const forAction = { capMs: PAGE_SETTLE.capMs, loadingCapMs: PAGE_SETTLE.capMs };

describe("settlePage before a snapshot", () => {
  it("does not wait for a page that has been quiet", async () => {
    const { current, clock } = fakePage({ changesAt: [-5_000] });

    expect(await settlePage(current, { ...forSnapshot, ...clock })).toEqual({ waitedMs: 0 });
  });

  it("waits for a page that is still changing to go quiet", async () => {
    const { current, clock } = fakePage({ changesAt: [0, 50, 100, 150, 200, 250, 300] });

    expect(await settlePage(current, { ...forSnapshot, ...clock })).toEqual({ waitedMs: 450 });
  });

  it("waits for a navigation's server and the new document, up to the loading cap", async () => {
    const { current, clock } = fakePage({ respondsAt: 1_800, newDocumentAt: 1_800, parsedAt: 2_100 });

    expect(await settlePage(current, { ...forSnapshot, ...clock })).toEqual({ waitedMs: 2_100 });
  });

  it("reports a page still loading at the loading cap", async () => {
    const { current, clock } = fakePage({ respondsAt: 60_000 });

    expect(await settlePage(current, { ...forSnapshot, ...clock })).toEqual({ waitedMs: 5_000, busy: "navigation" });
  });

  it("stops at the cap on a page that never goes quiet", async () => {
    const { current, clock } = fakePage({ changesAt: Array.from({ length: 100 }, (_, index) => index * 40) });

    expect(await settlePage(current, { ...forSnapshot, ...clock })).toEqual({ waitedMs: 1_000, busy: "changing" });
  });

  it("does not wait for a page it cannot watch", async () => {
    const { current, clock } = fakePage({ unwatchable: true, changesAt: [0] });

    expect(await settlePage(current, { ...forSnapshot, ...clock })).toEqual({ waitedMs: 0 });
  });
});

describe("settlePage after an action", () => {
  const watchFirst = async (page: ReturnType<typeof fakePage>) => {
    const watch = await watchPage(page.current());
    expect(watch).toBeDefined();
    return watch!;
  };

  it("waits for the action's first effect, then for the page to go quiet", async () => {
    const page = fakePage({ changesAt: [-5_000, 200, 260] });
    const watch = await watchFirst(page);

    const settled = await settlePage(page.current, { ...forAction, ...page.clock, after: { watch, evident: false } });

    expect(settled).toEqual({ waitedMs: 450 });
  });

  it("settles after the effect window when the action shows no effect", async () => {
    const page = fakePage({ changesAt: [-5_000] });
    const watch = await watchFirst(page);

    const settled = await settlePage(page.current, { ...forAction, ...page.clock, after: { watch, evident: false } });

    expect(settled).toEqual({ waitedMs: PAGE_SETTLE.effectMs });
  });

  it("counts the quiet from the end of an action whose effect is its own value", async () => {
    const page = fakePage({ changesAt: [-5_000] });
    const watch = await watchFirst(page);

    const settled = await settlePage(page.current, { ...forAction, ...page.clock, after: { watch, evident: true } });

    expect(settled).toEqual({ waitedMs: PAGE_SETTLE.quietMs });
  });

  it("counts a new document as the action's effect, and waits for it to go quiet", async () => {
    // The new document's watcher starts from zero changes, as the old one was.
    const page = fakePage({ navigatesAt: 20, respondsAt: 300, newDocumentAt: 300, parsedAt: 400, newDocumentChangesAt: [] });
    const watch = { ...(await watchFirst(page)), changes: 0 };

    const settled = await settlePage(page.current, { ...forAction, ...page.clock, after: { watch, evident: false } });

    expect(settled).toEqual({ waitedMs: 450 });
  });

  it("reports a navigation still waiting for its server at the action's cap", async () => {
    const page = fakePage({ navigatesAt: 20, respondsAt: 3_000 });
    const watch = await watchFirst(page);

    const settled = await settlePage(page.current, { ...forAction, ...page.clock, after: { watch, evident: false } });

    expect(settled).toEqual({ waitedMs: 1_000, busy: "navigation" });
  });

  it("keeps waiting through checks the page does not answer, up to the cap", async () => {
    const page = fakePage({ changesAt: [-5_000] });
    const watch = await watchFirst(page);
    const silent = () => ({ ...page.current(), contents: { executeJavaScriptInIsolatedWorld: async () => undefined } as never });

    const settled = await settlePage(silent, { ...forAction, ...page.clock, after: { watch, evident: false } });

    expect(settled).toEqual({ waitedMs: 1_000, busy: "changing" });
  });

  it("cannot watch a page between documents or one that cannot run the watcher", async () => {
    expect(await watchPage(fakePage({ respondsAt: 100 }).current())).toBeUndefined();
    expect(await watchPage(fakePage({ unwatchable: true }).current())).toBeUndefined();
  });
});

describe("readPageActivity", () => {
  it("gives up on a page that does not answer", async () => {
    const contents = { executeJavaScriptInIsolatedWorld: () => new Promise(() => undefined) } as never;

    expect(await readPageActivity(contents, 10)).toBeUndefined();
  });

  it("ignores a failed or malformed answer", async () => {
    const failing = { executeJavaScriptInIsolatedWorld: async () => Promise.reject(new Error("gone")) } as never;
    const malformed = { executeJavaScriptInIsolatedWorld: async () => ({ changes: "1" }) } as never;

    expect(await readPageActivity(failing)).toBeUndefined();
    expect(await readPageActivity(malformed)).toBeUndefined();
  });
});

describe("the page watcher script", () => {
  const run = () => (0, eval)(PAGE_ACTIVITY_SCRIPT) as PageActivity;
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__aoPageActivity;
    document.body.innerHTML = "";
  });

  it("counts DOM changes and reports how long the DOM has been quiet", async () => {
    expect(run()).toMatchObject({ changes: 0, loading: false });

    document.body.append(document.createElement("p"));
    await flush();
    document.body.setAttribute("class", "seat-selected");
    await flush();

    const activity = run();
    expect(activity.changes).toBe(2);
    expect(activity.quietMs).toBeGreaterThanOrEqual(0);
    expect(activity.quietMs).toBeLessThan(1_000);
  });

  it("ignores inline style changes, which animations make every frame", async () => {
    run();
    document.body.style.transform = "translateX(4px)";
    await flush();

    expect(run().changes).toBe(0);
  });
});
