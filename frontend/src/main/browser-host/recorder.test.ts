import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRecorder, SECRET_FILL_HOLD_MS, type RecorderDeps } from "./recorder";
import type { RecordedFrame } from "./recording-gif";
import type { BrowserEntry, BrowserSessionEntry } from "./types";

type Listener = (event: unknown, method: string, params: Record<string, unknown>) => void;

function fakeTab(tabId: string) {
  const listeners = new Set<Listener>();
  const commands: string[] = [];
  const contents = new EventEmitter() as EventEmitter & { debugger: unknown };
  contents.debugger = {
    on: (_event: "message", listener: Listener) => listeners.add(listener),
    removeListener: (_event: "message", listener: Listener) => listeners.delete(listener),
    isAttached: () => true,
    sendCommand: async (method: string) => {
      commands.push(method);
      return undefined;
    },
  };
  const entry = { tabId, view: { webContents: contents } } as unknown as BrowserEntry;
  // Each frame's data is unique unless repeated on purpose.
  const paint = (data: string) => {
    for (const listener of [...listeners]) listener({}, "Page.screencastFrame", { sessionId: 1, data, metadata: {} });
  };
  return { entry, paint, commands, contents };
}

const session = () => ({ viewId: "v1" }) as unknown as BrowserSessionEntry;

function setup(overrides: Partial<RecorderDeps> = {}) {
  const encoded: RecordedFrame[][] = [];
  const deps = {
    prepare: vi.fn(async () => undefined),
    sensitiveFocus: vi.fn(async () => false),
    encode: vi.fn(async (frames: RecordedFrame[]) => {
      encoded.push(frames.map((frame) => ({ ...frame })));
      return { data: new Uint8Array([0x47, 0x49, 0x46]), width: 960, height: 540, frames: frames.length, redactedFrames: frames.filter((f) => f.hidden).length };
    }),
    writeFile: vi.fn(async () => undefined),
    onChange: vi.fn(),
    ...overrides,
  } satisfies RecorderDeps;
  return { recorder: createRecorder(deps), deps, encoded };
}

// base64 of distinct bytes, so the ring stores real buffers.
const data = (n: number) => Buffer.from([n]).toString("base64");

describe("createRecorder", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps at most one changed frame per tick and saves the GIF where asked", async () => {
    const { recorder, deps, encoded } = setup();
    const tab = fakeTab("t1");
    const s = session();
    await recorder.start(s, tab.entry, { fps: 5 });
    expect(deps.onChange).toHaveBeenLastCalledWith(s, expect.objectContaining({ active: true, maxSeconds: 30 }));
    expect(tab.commands).toContain("Page.startScreencast");

    tab.paint(data(1));
    tab.paint(data(2));
    await vi.advanceTimersByTimeAsync(200);
    // Nothing changed: no frame.
    await vi.advanceTimersByTimeAsync(200);
    tab.paint(data(3));
    await vi.advanceTimersByTimeAsync(200);
    tab.paint(data(3));
    await vi.advanceTimersByTimeAsync(200);

    expect(recorder.status(s)).toMatchObject({ recording: true, frames: 2, fps: 5 });
    const result = await recorder.stop(s, "/tmp/out.gif");
    expect(encoded[0].map((frame) => frame.jpeg[0])).toEqual([2, 3]);
    expect(deps.writeFile).toHaveBeenCalledWith("/tmp/out.gif", expect.any(Uint8Array));
    expect(result).toMatchObject({ recording: false, path: "/tmp/out.gif", bytes: 3, frames: 2, stoppedBy: "stop" });
    expect(deps.onChange).toHaveBeenLastCalledWith(s, undefined);
    expect(tab.commands).toContain("Page.stopScreencast");
    expect(recorder.status(s)).toEqual({ recording: false });
  });

  it("stops itself at the duration cap and keeps the result for the next stop", async () => {
    const { recorder } = setup();
    const tab = fakeTab("t1");
    const s = session();
    await recorder.start(s, tab.entry, { maxSeconds: 2 });
    tab.paint(data(1));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(recorder.isActive(s)).toBe(false);
    expect(recorder.status(s)).toMatchObject({ recording: false, stoppedBy: "duration", unsaved: true });
    await expect(recorder.start(s, tab.entry, {})).rejects.toMatchObject({ code: "BROWSER_RECORD_UNSAVED" });
    expect(await recorder.stop(s, "/tmp/a.gif")).toMatchObject({ stoppedBy: "duration", frames: 1 });
  });

  it("stops when its tab closes", async () => {
    const { recorder } = setup();
    const tab = fakeTab("t1");
    const s = session();
    await recorder.start(s, tab.entry, {});
    tab.paint(data(1));
    await vi.advanceTimersByTimeAsync(200);
    tab.contents.emit("destroyed");
    expect(recorder.status(s)).toMatchObject({ recording: false, stoppedBy: "tab-closed" });
  });

  it("blanks frames while focus is in a sensitive field, including the one just before", async () => {
    let sensitive = false;
    const { recorder, encoded } = setup({ sensitiveFocus: vi.fn(async () => sensitive) });
    const tab = fakeTab("t1");
    const s = session();
    await recorder.start(s, tab.entry, { fps: 10 });
    tab.paint(data(1));
    await vi.advanceTimersByTimeAsync(1_000);
    tab.paint(data(2));
    await vi.advanceTimersByTimeAsync(100);
    sensitive = true;
    tab.paint(data(3));
    await vi.advanceTimersByTimeAsync(100);
    tab.paint(data(4));
    await vi.advanceTimersByTimeAsync(100);
    sensitive = false;
    tab.paint(data(5));
    await vi.advanceTimersByTimeAsync(100);
    tab.paint(data(6));
    await vi.advanceTimersByTimeAsync(100);
    await recorder.stop(s, "/tmp/b.gif");
    expect(encoded[0].map((frame) => [frame.jpeg[0], frame.hidden])).toEqual([
      [1, false],
      [2, true],
      [3, true],
      [4, true],
      [5, true],
      [6, false],
    ]);
  });

  it("hides the frames a focus check still in flight covers when the recording stops", async () => {
    let answer: ((sensitive: boolean) => void) | undefined;
    const { recorder, encoded } = setup({
      sensitiveFocus: vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; })),
    });
    const tab = fakeTab("t1");
    const s = session();
    await recorder.start(s, tab.entry, { fps: 10 });
    tab.paint(data(1));
    await vi.advanceTimersByTimeAsync(1_000);
    answer?.(false);
    await vi.advanceTimersByTimeAsync(0);
    tab.paint(data(2));
    await vi.advanceTimersByTimeAsync(100);
    // Stopped before the check for frame 2 answers.
    await recorder.stop(s, "/tmp/f.gif");
    answer?.(true);
    expect(encoded[0].map((frame) => [frame.jpeg[0], frame.hidden])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  it("treats a failed focus check as sensitive until a check succeeds", async () => {
    let fail = true;
    const { recorder, encoded } = setup({
      sensitiveFocus: vi.fn(async () => {
        if (fail) throw new Error("eval failed");
        return false;
      }),
    });
    const tab = fakeTab("t1");
    const s = session();
    await recorder.start(s, tab.entry, { fps: 10 });
    tab.paint(data(1));
    await vi.advanceTimersByTimeAsync(100);
    tab.paint(data(2));
    await vi.advanceTimersByTimeAsync(100);
    fail = false;
    tab.paint(data(3));
    await vi.advanceTimersByTimeAsync(100);
    tab.paint(data(4));
    await vi.advanceTimersByTimeAsync(100);
    await recorder.stop(s, "/tmp/g.gif");
    expect(encoded[0].map((frame) => [frame.jpeg[0], frame.hidden])).toEqual([
      [1, true],
      [2, true],
      [3, true],
      [4, false],
    ]);
  });

  it("drops a focus answer about the tab the agent left and checks the new one", async () => {
    const answers: Array<{ tab: string; resolve: (sensitive: boolean) => void }> = [];
    const { recorder, encoded } = setup({
      sensitiveFocus: vi.fn((entry: BrowserEntry) => new Promise<boolean>((resolve) => answers.push({ tab: entry.tabId, resolve }))),
    });
    const first = fakeTab("t1");
    const second = fakeTab("t2");
    const s = session();
    await recorder.start(s, first.entry, { fps: 10 });
    first.paint(data(1));
    await vi.advanceTimersByTimeAsync(100);
    expect(answers.map((a) => a.tab)).toEqual(["t1"]);
    await vi.advanceTimersByTimeAsync(50);
    await recorder.follow(s, second.entry);
    second.paint(data(2));
    await vi.advanceTimersByTimeAsync(100);
    // The old tab's answer must not clear the new tab's unknown state.
    answers[0].resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(answers.map((a) => a.tab)).toEqual(["t1", "t2"]);
    answers[1].resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    await recorder.stop(s, "/tmp/h.gif");
    expect(encoded[0].map((frame) => [frame.jpeg[0], frame.hidden])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  it("still hides the left tab's frames when its late focus answer is sensitive", async () => {
    const answers: Array<(sensitive: boolean) => void> = [];
    const { recorder, encoded } = setup({
      sensitiveFocus: vi.fn(() => new Promise<boolean>((resolve) => answers.push(resolve))),
    });
    const first = fakeTab("t1");
    const second = fakeTab("t2");
    const s = session();
    await recorder.start(s, first.entry, { fps: 10 });
    first.paint(data(1));
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(50);
    await recorder.follow(s, second.entry);
    answers[0](true);
    await vi.advanceTimersByTimeAsync(0);
    answers[1](false);
    await vi.advanceTimersByTimeAsync(0);
    second.paint(data(2));
    await vi.advanceTimersByTimeAsync(100);
    answers[2]?.(false);
    await vi.advanceTimersByTimeAsync(0);
    await recorder.stop(s, "/tmp/i.gif");
    expect(encoded[0].map((frame) => [frame.jpeg[0], frame.hidden])).toEqual([
      [1, true],
      [2, false],
    ]);
  });

  it("installs no timers when stopped while the tab is being prepared", async () => {
    let ready: (() => void) | undefined;
    const { recorder } = setup({ prepare: vi.fn(() => new Promise<void>((resolve) => { ready = resolve; })) });
    const tab = fakeTab("t1");
    const s = session();
    const starting = recorder.start(s, tab.entry, {});
    await vi.advanceTimersByTimeAsync(0);
    recorder.end(s, "stop");
    const timers = vi.getTimerCount();
    ready?.();
    await starting;
    expect(vi.getTimerCount()).toBe(timers);
  });

  it("retries attaching a tab whose first attach failed", async () => {
    let failNext = false;
    const prepare = vi.fn(async () => {
      if (failNext) {
        failNext = false;
        throw new Error("not ready");
      }
    });
    const { recorder } = setup({ prepare });
    const first = fakeTab("t1");
    const second = fakeTab("t2");
    const s = session();
    await recorder.start(s, first.entry, {});
    failNext = true;
    await expect(recorder.follow(s, second.entry)).rejects.toThrow("not ready");
    await recorder.follow(s, second.entry);
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(second.commands).toContain("Page.startScreencast");
  });

  it("blanks frames during a saved-login fill and for a moment after", async () => {
    const { recorder, encoded } = setup();
    const tab = fakeTab("t1");
    const s = session();
    await recorder.start(s, tab.entry, { fps: 10 });
    tab.paint(data(1));
    await vi.advanceTimersByTimeAsync(1_000);
    recorder.noteSecretFill(s, "start");
    tab.paint(data(2));
    await vi.advanceTimersByTimeAsync(100);
    recorder.noteSecretFill(s, "end");
    tab.paint(data(3));
    await vi.advanceTimersByTimeAsync(SECRET_FILL_HOLD_MS + 200);
    tab.paint(data(4));
    await vi.advanceTimersByTimeAsync(400);
    await recorder.stop(s, "/tmp/c.gif");
    expect(encoded[0].map((frame) => [frame.jpeg[0], frame.hidden])).toEqual([
      [1, false],
      [2, true],
      [3, true],
      [4, false],
    ]);
  });

  it("follows the agent to another tab and leaves the old tab's screencast", async () => {
    const { recorder, encoded } = setup();
    const first = fakeTab("t1");
    const second = fakeTab("t2");
    const s = session();
    await recorder.start(s, first.entry, {});
    first.paint(data(1));
    await vi.advanceTimersByTimeAsync(200);
    await recorder.follow(s, second.entry);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.commands).toContain("Page.stopScreencast");
    first.paint(data(9));
    second.paint(data(2));
    await vi.advanceTimersByTimeAsync(200);
    expect(recorder.status(s)).toMatchObject({ tabId: "t2" });
    await recorder.stop(s, "/tmp/d.gif");
    expect(encoded[0].map((frame) => frame.jpeg[0])).toEqual([1, 2]);
  });

  it("refuses bad options, a second recording, and a relative output path", async () => {
    const { recorder } = setup();
    const tab = fakeTab("t1");
    const s = session();
    await expect(recorder.start(s, tab.entry, { fps: 11 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(recorder.start(s, tab.entry, { maxSeconds: 61 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await recorder.start(s, tab.entry, {});
    await expect(recorder.start(s, tab.entry, {})).rejects.toMatchObject({ code: "BROWSER_RECORD_ACTIVE" });
    await expect(recorder.stop(s, "out.gif")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(recorder.isActive(s)).toBe(true);
  });

  it("keeps an encoded recording when saving fails, so the next stop can save it", async () => {
    const writeFile = vi.fn(async () => undefined).mockRejectedValueOnce(Object.assign(new Error("exists"), { code: "EEXIST" }));
    const { recorder } = setup({ writeFile });
    const tab = fakeTab("t1");
    const s = session();
    await recorder.start(s, tab.entry, {});
    tab.paint(data(1));
    await vi.advanceTimersByTimeAsync(200);
    await expect(recorder.stop(s, "/tmp/taken.gif")).rejects.toThrow("exists");
    expect(await recorder.stop(s, "/tmp/free.gif")).toMatchObject({ path: "/tmp/free.gif", frames: 1 });
    expect(recorder.status(s)).toEqual({ recording: false });
  });

  it("removes its tab-close listeners when the recording ends", async () => {
    const { recorder } = setup();
    const first = fakeTab("t1");
    const second = fakeTab("t2");
    const s = session();
    await recorder.start(s, first.entry, {});
    await recorder.follow(s, second.entry);
    expect(first.contents.listenerCount("destroyed")).toBe(1);
    expect(second.contents.listenerCount("destroyed")).toBe(1);
    recorder.end(s, "stop");
    expect(first.contents.listenerCount("destroyed")).toBe(0);
    expect(second.contents.listenerCount("destroyed")).toBe(0);
  });

  it("reports nothing to save without a recording", async () => {
    const { recorder, deps } = setup();
    expect(await recorder.stop(session(), "/tmp/e.gif")).toEqual({ recording: false });
    expect(deps.writeFile).not.toHaveBeenCalled();
  });

  it("ends with the session", async () => {
    const { recorder, deps } = setup();
    const tab = fakeTab("t1");
    const s = session();
    await recorder.start(s, tab.entry, {});
    recorder.end(s, "session-ended");
    expect(recorder.status(s)).toMatchObject({ stoppedBy: "session-ended" });
    expect(deps.onChange).toHaveBeenLastCalledWith(s, undefined);
  });
});
