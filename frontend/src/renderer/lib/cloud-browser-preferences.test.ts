import { describe, expect, it, vi } from "vitest";
import { CloudCpError, type CloudCpClient } from "./cloud-cp";
import { localBrowserPreferences, withBrowserPreferences } from "./cloud-browser-preferences";
import { createCloudSession } from "./cloud-session-create";

const base = {
	projectId: "00000000-0000-0000-0000-000000000001",
	kind: "worker" as const,
	harness: "claude-code",
	displayName: "s",
	prompt: "go",
};
const prefs = { language: "de-DE", timeZone: "Europe/Berlin", colorScheme: "dark" as const };

function fakeClient() {
	const createSession = vi.fn(async () => ({ session: { id: "s1" } }));
	const createStandaloneAgent = vi.fn(async () => ({ project: { id: "p1" }, session: { id: "s1" } }));
	const ensureChatOrchestrator = vi.fn(async () => ({ state: "ready" }));
	return {
		client: { createSession, createStandaloneAgent, ensureChatOrchestrator } as unknown as CloudCpClient,
		createSession, createStandaloneAgent, ensureChatOrchestrator,
	};
}

describe("withBrowserPreferences", () => {
	it("pins the preferences of a create whose response was lost", async () => {
		const { client, createSession } = fakeClient();
		createSession.mockRejectedValueOnce(new Error("offline"));
		const local = vi.fn().mockReturnValueOnce(prefs).mockReturnValue({ colorScheme: "light" });
		const wrapped = withBrowserPreferences(client, () => true, local);
		const options = { idempotencyKey: "create" };
		await expect(wrapped.createSession("org", base, options)).rejects.toThrow("offline");
		await wrapped.createSession("org", base, options);
		expect(createSession.mock.calls[1]).toEqual(createSession.mock.calls[0]);
		await wrapped.createSession("org", base, { idempotencyKey: "other" });
		expect(local).toHaveBeenCalledTimes(2);
	});

	it("adds the person's preferences to creates when the control plane takes them", async () => {
		const { client, createSession, createStandaloneAgent } = fakeClient();
		const wrapped = withBrowserPreferences(client, () => true, () => prefs);
		await wrapped.createSession("org", base, { idempotencyKey: "k" });
		expect(createSession).toHaveBeenCalledWith("org", { ...base, browserPreferences: prefs }, { idempotencyKey: "k" });
		const { projectId: _p, kind: _k, ...agent } = base;
		await wrapped.createStandaloneAgent("org", agent);
		expect(createStandaloneAgent).toHaveBeenCalledWith("org", { ...agent, browserPreferences: prefs }, undefined);
	});

	it("adds them to an ensure-chat, which may start the orchestrator", async () => {
		const { client, ensureChatOrchestrator } = fakeClient();
		await withBrowserPreferences(client, () => true, () => prefs).ensureChatOrchestrator("org", "p1", { harness: "codex" });
		expect(ensureChatOrchestrator).toHaveBeenLastCalledWith("org", "p1", { harness: "codex", browserPreferences: prefs }, undefined);
		await withBrowserPreferences(client, () => true, () => prefs).ensureChatOrchestrator("org", "p1");
		expect(ensureChatOrchestrator).toHaveBeenLastCalledWith("org", "p1", { browserPreferences: prefs }, undefined);
		await withBrowserPreferences(client, () => false, () => prefs).ensureChatOrchestrator("org", "p1", { harness: "codex" });
		expect(ensureChatOrchestrator).toHaveBeenLastCalledWith("org", "p1", { harness: "codex" }, undefined);
	});

	it("gates both create endpoints on the request's organization", async () => {
		const { client, createSession, createStandaloneAgent } = fakeClient();
		const offered = vi.fn((orgId: string) => orgId === "supported");
		const wrapped = withBrowserPreferences(client, offered, () => prefs);
		const { projectId: _p, kind: _k, ...agent } = base;
		for (const orgId of ["supported", "unsupported"]) {
			await wrapped.createSession(orgId, base);
			await wrapped.createStandaloneAgent(orgId, agent);
			const extra = orgId === "supported" ? { browserPreferences: prefs } : {};
			expect(createSession).toHaveBeenLastCalledWith(orgId, { ...base, ...extra }, undefined);
			expect(createStandaloneAgent).toHaveBeenLastCalledWith(orgId, { ...agent, ...extra }, undefined);
		}
		expect(offered.mock.calls).toEqual([["supported"], ["supported"], ["unsupported"], ["unsupported"]]);
	});

	it("leaves them out for an older control plane, which rejects an unknown field", async () => {
		const { client, createSession } = fakeClient();
		await withBrowserPreferences(client, () => false, () => prefs).createSession("org", base);
		expect(createSession).toHaveBeenCalledWith("org", base, undefined);
	});

	it("keeps preferences the caller set", async () => {
		const { client, createSession } = fakeClient();
		const own = { colorScheme: "light" as const };
		await withBrowserPreferences(client, () => true, () => prefs).createSession("org", { ...base, browserPreferences: own });
		expect(createSession).toHaveBeenCalledWith("org", { ...base, browserPreferences: own }, undefined);
	});

	it("drops preferences the caller set when the organization does not take them", async () => {
		const { client, createSession, createStandaloneAgent, ensureChatOrchestrator } = fakeClient();
		const wrapped = withBrowserPreferences(client, () => false, () => prefs);
		const { projectId: _p, kind: _k, ...agent } = base;
		await wrapped.createSession("org", { ...base, browserPreferences: prefs });
		await wrapped.createStandaloneAgent("org", { ...agent, browserPreferences: prefs });
		await wrapped.ensureChatOrchestrator("org", "p1", { harness: "codex", browserPreferences: prefs });
		expect(createSession.mock.calls).toStrictEqual([["org", base, undefined]]);
		expect(createStandaloneAgent.mock.calls).toStrictEqual([["org", agent, undefined]]);
		expect(ensureChatOrchestrator.mock.calls).toStrictEqual([["org", "p1", { harness: "codex" }, undefined]]);
	});

	it("sends a refused request once more without them when the cached offering is out of date", async () => {
		const refusal = new CloudCpError("unknown field", { status: 400, code: "invalid_request" });
		const { client, createSession, createStandaloneAgent, ensureChatOrchestrator } = fakeClient();
		createSession.mockRejectedValueOnce(refusal);
		createStandaloneAgent.mockRejectedValueOnce(refusal);
		ensureChatOrchestrator.mockRejectedValueOnce(refusal);
		const outdated = vi.fn();
		const wrapped = withBrowserPreferences(client, () => true, () => prefs, outdated);
		const options = { idempotencyKey: "k" };
		const chat = { ...base, interfaceMode: "chat" as const };
		const { projectId: _p, kind: _k, ...agent } = base;
		// The session create's own fallback would drop the interface: it must not be reached.
		await createCloudSession(wrapped, "org", chat, options);
		await wrapped.createStandaloneAgent("org", agent, options);
		await wrapped.ensureChatOrchestrator("org", "p1", { harness: "codex" });
		expect(createSession.mock.calls).toStrictEqual([
			["org", { ...chat, browserPreferences: prefs }, options],
			["org", chat, options],
		]);
		expect(createStandaloneAgent.mock.calls).toStrictEqual([
			["org", { ...agent, browserPreferences: prefs }, options],
			["org", agent, options],
		]);
		expect(ensureChatOrchestrator.mock.calls).toStrictEqual([
			["org", "p1", { harness: "codex", browserPreferences: prefs }, undefined],
			["org", "p1", { harness: "codex" }, undefined],
		]);
		expect(outdated).toHaveBeenCalledTimes(3);
	});

	it("does not repeat a request that failed for another reason", async () => {
		const { client, createSession } = fakeClient();
		const failure = new CloudCpError("busy", { status: 503, code: "unavailable" });
		createSession.mockRejectedValueOnce(failure);
		await expect(withBrowserPreferences(client, () => true, () => prefs).createSession("org", base)).rejects.toBe(failure);
		expect(createSession).toHaveBeenCalledTimes(1);
	});
});

describe("localBrowserPreferences", () => {
	it("reads the language, IANA time zone and color scheme", () => {
		vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-color-scheme: dark)" }));
		try {
			const local = localBrowserPreferences();
			expect(local.language).toBe(navigator.language);
			expect(local.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
			expect(local.colorScheme).toBe("dark");
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
