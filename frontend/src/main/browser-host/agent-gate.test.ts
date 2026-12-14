import { describe, expect, it, vi } from "vitest";
import { gateAgentCommands, handoffReason } from "./agent-gate";
import { createBrowserControl } from "./browser-control";

function setup(maxWaitMs = 10_000, canHold = true) {
  const control = createBrowserControl(() => undefined);
  const urls = new Map<string, string>([["s1", "http://a.test/form"], ["s2", "http://b.test/"]]);
  const execute = vi.fn(async (_id: string, _action: string, _args?: unknown, signal?: AbortSignal) =>
    new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("aborted")));
      setTimeout(() => resolve("done"), 50);
    }));
  const prepare = vi.fn(async () => undefined);
  const gated = gateAgentCommands(execute as never, {
    control,
    pageUrl: (id) => urls.get(id) ?? "",
    tabUrls: (_id, tabIds) => tabIds.map((tabId) => `http://tabs.test/${tabId}`),
    canHold: () => canHold,
    prepare,
    maxWaitMs,
  });
  return { control, execute, prepare, gated, go: (id: string, next: string) => { urls.set(id, next); } };
}

describe("gateAgentCommands", () => {
  it("runs commands while the agent has control", async () => {
    await expect(setup().gated("s1", "run", { code: "1" })).resolves.toBe("done");
  });

  it("stops a running script on takeover and reports the interruption once given back", async () => {
    const { control, gated, go } = setup();
    const pending = gated("s1", "run", { code: "1" });
    control.take("s1");
    await Promise.resolve();
    go("s1", "http://a.test/done");
    setTimeout(() => control.giveBack("s1"), 20);
    const result = (await pending) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, userControl: "interrupted" });
    expect(result.notice).toMatch(/stopped partway/);
    expect(result.notice).not.toMatch(/a\.test/);
    expect(result.output).toBe("Page before: http://a.test/form\nPage now: http://a.test/done");
  });

  it("holds a later command without running it, reads included", async () => {
    const { control, execute, gated } = setup();
    control.take("s1");
    const click = gated("s1", "click", {});
    const tabs = gated("s1", "tabs", {});
    control.giveBack("s1");
    await expect(click).rejects.toMatchObject({ code: "BROWSER_USER_TOOK_OVER", message: expect.stringContaining("did not run") });
    await expect(tabs).rejects.toMatchObject({ code: "BROWSER_USER_TOOK_OVER" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps control with the person after the wait, and stops waiting on Stop", async () => {
    const { control, gated } = setup(10);
    control.take("s1");
    await expect(gated("s1", "run", { code: "1" })).resolves.toMatchObject({ userControl: "held" });
    await expect(gated("s1", "click", {})).rejects.toMatchObject({ code: "BROWSER_USER_HAS_CONTROL" });
    expect(control.hold("s1")).toBeDefined();
    const other = setup();
    other.control.take("s2");
    const stop = new AbortController();
    const stopped = other.gated("s2", "run", { code: "1" }, stop.signal);
    stop.abort();
    await expect(stopped).rejects.toMatchObject({ code: "BROWSER_COMMAND_CANCELED" });
    expect(other.control.hold("s2")).toBeDefined();
  });

  it("ends a wait when the browser closes", async () => {
    const { control, gated } = setup();
    control.take("s1");
    const pending = gated("s1", "click", {});
    control.close("s1");
    await expect(pending).rejects.toMatchObject({ code: "BROWSER_SESSION_ENDED" });
  });

  it("lets another session work while one waits on its person", async () => {
    const { control, gated } = setup();
    control.take("s1");
    const waiting = gated("s1", "click", {});
    await expect(gated("s2", "run", { code: "1" })).resolves.toBe("done");
    control.giveBack("s1");
    await expect(waiting).rejects.toMatchObject({ code: "BROWSER_USER_TOOK_OVER" });
  });

  it("never runs a command sent during a hold that waited behind another until after it", async () => {
    const { control, execute, gated } = setup();
    const receivedAt = Date.now();
    control.take("s1");
    await new Promise((resolve) => setTimeout(resolve, 5));
    control.giveBack("s1");
    const context = { requestApproval: vi.fn(), receivedAt } as never;
    await expect(gated("s1", "click", {}, undefined, context)).rejects.toMatchObject({ code: "BROWSER_USER_TOOK_OVER", message: expect.stringContaining("did not run") });
    await expect(gated("s1", "snapshot", {}, undefined, context)).rejects.toMatchObject({ code: "BROWSER_USER_TOOK_OVER" });
    await expect(gated("s1", "run", { code: "1" }, undefined, context)).resolves.toMatchObject({ userControl: "interrupted", notice: expect.stringContaining("did not run") });
    expect(execute).not.toHaveBeenCalled();
    // Sent after the person gave the browser back: runs.
    await expect(gated("s1", "click", {}, undefined, { requestApproval: vi.fn(), receivedAt: Date.now() + 1 } as never)).resolves.toBe("done");
    // Another session is unaffected.
    await expect(gated("s2", "click", {}, undefined, context)).resolves.toBe("done");
  });

  it("tells the next command once about a hold taken and given back between commands", async () => {
    const { control, execute, gated } = setup();
    control.take("s1");
    control.touch("s1", "t2");
    control.touch("s1", "t5");
    control.giveBack("s1");
    const result = (await gated("s1", "run", { code: "1" }, undefined, { requestApproval: vi.fn(), receivedAt: Date.now() + 1 } as never)) as Record<string, unknown>;
    expect(result).toMatchObject({ userControl: "interrupted", notice: expect.stringContaining("did not run") });
    expect(result.output).toBe("Page now: http://a.test/form\nPage the user worked in: http://tabs.test/t2\nPage the user worked in: http://tabs.test/t5");
    expect(execute).not.toHaveBeenCalled();
    await expect(gated("s1", "run", { code: "1" })).resolves.toBe("done");
  });

  it("refuses a handoff where no composer can give the browser back", async () => {
    const { control, gated } = setup(10_000, false);
    await expect(gated("s1", "run", { handoff: "Sign in" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(control.hold("s1")).toBeUndefined();
  });

  it("lets commands that touch no page through", async () => {
    const { control, execute, gated } = setup();
    control.take("s1");
    await gated("s1", "profile", {});
    expect(execute).toHaveBeenCalledOnce();
  });

  it("hands the browser over without running a script and returns when Done", async () => {
    const { control, execute, prepare, gated, go } = setup();
    const pending = gated("s1", "run", { handoff: "  Sign in\\nto GitHub  " });
    await vi.waitFor(() => expect(control.hold("s1")?.reason).toBe("Sign in\\nto GitHub"));
    expect(prepare).toHaveBeenCalledWith("s1", undefined);
    go("s1", "http://a.test/home");
    control.giveBack("s1", control.hold("s1")!.id);
    const result = (await pending) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, userControl: "returned" });
    expect(result.output).toContain("Page now: http://a.test/home");
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects a blank, oversized or mixed handoff", async () => {
    const { gated } = setup();
    await expect(gated("s1", "run", { handoff: " \u0007 " })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(gated("s1", "run", { handoff: "x".repeat(301) })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(gated("s1", "run", { handoff: "Pay", code: "1" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("strips control characters and newlines from a reason", () => {
    expect(handoffReason("Sign\u0000 in\n‮now")).toBe("Sign in now");
  });
});
