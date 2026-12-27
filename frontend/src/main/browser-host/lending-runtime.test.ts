// @vitest-environment node
import { expect, it, vi } from "vitest";
import { LendingPanelBrowserRuntime } from "./lending-runtime";
import { remoteBrowserSessionId } from "./utils";

// Raw agent-browser argv only works while its session, its tabs and its cleanup all stay on agent-browser.
it("keeps a lent browser on agent-browser and a local one on the panel engine", async () => {
	const lent = {
		prepare: vi.fn(async () => undefined),
		runAction: vi.fn(async () => ({})),
		screenshot: vi.fn(),
		runRaw: vi.fn(async () => ({ output: "ok" })),
		hasActiveClient: vi.fn(() => false),
		reconcileTargets: vi.fn(),
		closeSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => undefined),
	};
	const runtime = new LendingPanelBrowserRuntime({}, lent as never);
	const lentId = remoteBrowserSessionId("h_box", "s");
	const provider = {} as never;

	await runtime.runAction(lentId, "tab-select", { tabId: "t1" }, provider);
	expect(await runtime.runRaw(lentId, ["snapshot"], provider)).toEqual({ output: "ok" });
	runtime.reconcileTargets(lentId);
	await runtime.closeSession(lentId);
	expect(lent.runAction).toHaveBeenCalledOnce();
	expect(lent.reconcileTargets).toHaveBeenCalledOnce();
	expect(lent.closeSession).toHaveBeenCalledExactlyOnceWith(lentId);

	await runtime.runAction("sess-1", "tab-select", { tabId: "t1" }, provider).catch(() => undefined);
	runtime.reconcileTargets("sess-1");
	await runtime.closeSession("sess-1");
	expect(lent.runAction).toHaveBeenCalledOnce();
	expect(lent.reconcileTargets).toHaveBeenCalledOnce();
	expect(lent.closeSession).toHaveBeenCalledOnce();

	await runtime.dispose();
	expect(lent.dispose).toHaveBeenCalledOnce();
});

it("moves a session to agent-browser and back when Browser scripts are switched", async () => {
	const native = {
		runAction: vi.fn(async () => ({})),
		closeSession: vi.fn(async () => undefined),
		hasActiveClient: vi.fn(() => false),
	};
	const runtime = new LendingPanelBrowserRuntime({}, native as never);
	const provider = {} as never;

	expect(await runtime.useAgentBrowser("sess-1", true)).toBe(true);
	expect(await runtime.useAgentBrowser("sess-1", true)).toBe(false);
	await runtime.runAction("sess-1", "click", { ref: "e1" }, provider);
	expect(native.runAction).toHaveBeenCalledOnce();
	expect(runtime.onAgentBrowser("sess-2")).toBe(false);

	expect(await runtime.useAgentBrowser("sess-1", false)).toBe(true);
	expect(native.closeSession).toHaveBeenCalledExactlyOnceWith("sess-1");
	await runtime.runAction("sess-1", "click", { ref: "e1" }, provider).catch(() => undefined);
	expect(native.runAction).toHaveBeenCalledOnce();
	expect(await runtime.useAgentBrowser(remoteBrowserSessionId("h_box", "s"), false)).toBe(false);
});
