import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { CloudMe, CloudOrganization, CloudProject, CloudSession } from "./types";
import { clearSessionPeople, useSessionPeople } from "./peopleStore";

type Fn = Mock<(...args: any[]) => any>;
const fixtures = vi.hoisted(() => ({
	retrying: [] as Array<{ cancelled: () => boolean }>,
	client: {} as Record<string, Fn>,
	options: undefined as { onForbidden?: () => void } | undefined,
	unregister: undefined as unknown as Fn,
	register: undefined as unknown as Fn,
	forgetDrafts: undefined as unknown as Fn,
	forgetAccountState: undefined as unknown as Fn,
	accountChanged: undefined as undefined | ((account: { id: string; email: string } | null, change?: { expired?: true }) => void),
	accountState: { kind: "signed-in", account: { id: "u1", email: "u@example.com" } } as { kind: string; account?: { id: string; email: string } },
	signOutOfAccount: undefined as unknown as Fn,
	permissionGranted: undefined as (() => void) | undefined,
	savedBoard: null as unknown,
	saveBoard: undefined as unknown as Fn,
	appState: new Set<(state: string) => void>(),
	polling: false,
}));

vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: (_event: string, listener: (state: string) => void) => {
	fixtures.appState.add(listener);
	return { remove: () => { fixtures.appState.delete(listener); } };
} } }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1.2.3" } } }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
vi.mock("expo/fetch", () => ({ fetch: () => undefined }));
vi.mock("expo-router", () => ({ router: { push: () => undefined } }));
vi.mock("../account", () => ({
	getAccountAccessToken: async () => "token",
	loadAccountState: async () => fixtures.accountState,
	getAccountState: () => fixtures.accountState,
	onAccountChange: (listener: (account: { id: string; email: string } | null, change?: { expired?: true }) => void) => {
		fixtures.accountChanged = listener;
		return () => {};
	},
	signInToAccount: async () => null,
	signOutOfAccount: (...args: unknown[]) => fixtures.signOutOfAccount(...args),
}));
vi.mock("../accountHosts", () => ({ clearAccountHosts: async () => {}, syncAccountHosts: async () => {} }));
vi.mock("../appStatePoll", () => ({ shouldPoll: (state: string) => fixtures.polling && state === "active" }));
vi.mock("../push", () => ({ onPushPermissionGranted: (listener: () => void) => { fixtures.permissionGranted = listener; return () => {}; } }));
vi.mock("./drafts", () => ({ forgetCloudDrafts: (...args: unknown[]) => fixtures.forgetDrafts(...args) }));
vi.mock("./cloudBoard", () => ({
	loadCloudBoard: async () => fixtures.savedBoard,
	cloudBoardSaver: { schedule: (...args: unknown[]) => fixtures.saveBoard(...args), flush: async () => {} },
}));
vi.mock("../forgetLocalState", () => ({ forgetAccountState: (...args: unknown[]) => fixtures.forgetAccountState(...args) }));
vi.mock("./push", () => ({
	registerCloudPush: (...args: unknown[]) => fixtures.register(...args),
	registerCloudPushUntilTaken: (register: () => Promise<unknown>, options: { cancelled: () => boolean }) => {
		fixtures.retrying.push(options);
		return register();
	},
	unregisterCloudPush: (...args: unknown[]) => fixtures.unregister(...args),
}));
vi.mock("./client", async (actual) => ({
	...(await actual<typeof import("./client")>()),
	createCloudClient: (options: { onForbidden?: () => void }) => {
		fixtures.options = options;
		return fixtures.client;
	},
}));

const { CloudProvider, CloudPushRemovalError, useCloud } = await import("./CloudProvider");
type CloudState = ReturnType<typeof useCloud>;

const org = (id: string): CloudOrganization => ({ id, slug: id, displayName: id, role: "owner" });
const me = (orgId: string, extra: Partial<CloudMe> = {}): CloudMe => ({ user: { id: "u1", email: "u@example.com", displayName: "U" }, organizations: [org(orgId)], activeOrganizationId: orgId, chatHarnesses: ["claude-code"], ...extra });
const project = (id: string, orgId: string) => ({ id, orgId, displayName: id }) as unknown as CloudProject;
const page = <T,>(items: T[]) => ({ items, page: { hasMore: false } });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

let renderer: ReactTestRenderer | undefined;
let latest: CloudState | undefined;
function Probe() {
	latest = useCloud();
	return null;
}
async function mount() {
	await act(async () => { renderer = create(createElement(CloudProvider, null, createElement(Probe))); await flush(); });
}
const reResolve = () => act(async () => { fixtures.options?.onForbidden?.(); await flush(); });

beforeEach(() => {
	fixtures.retrying = [];
	fixtures.unregister = vi.fn(async () => true);
	fixtures.register = vi.fn(async () => ({ ok: true }));
	fixtures.forgetDrafts = vi.fn(async () => {});
	fixtures.forgetAccountState = vi.fn(async () => {});
	fixtures.signOutOfAccount = vi.fn(async () => {});
	fixtures.savedBoard = null;
	fixtures.saveBoard = vi.fn();
	fixtures.polling = false;
	fixtures.accountState = { kind: "signed-in", account: { id: "u1", email: "u@example.com" } };
	fixtures.client = {
		getMe: vi.fn(async () => me("a")),
		listProjects: vi.fn(async (orgId: string) => page([project(`${orgId}-p`, orgId)])),
		listSessions: vi.fn(async () => page([])),
		listProviderConnections: vi.fn(async () => ({ providerConnections: [] })),
		listNotifications: vi.fn(async () => ({ items: [], unreadCount: 0 })),
		createOrganization: vi.fn(),
	};
});

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	latest = undefined;
});

describe("CloudProvider", () => {
	it("draws the account's saved board while sign-in is out, then the reads replace it", async () => {
		fixtures.savedBoard = { account: "u1", savedAt: 1, me: me("a"), org: org("a"), projects: [project("saved-p", "a")], sessions: [{ id: "s0", projectId: "saved-p" }] };
		let answerMe!: (value: CloudMe) => void;
		fixtures.client.getMe.mockImplementationOnce(() => new Promise((resolve) => { answerMe = resolve; }));
		await mount();
		expect(latest).toMatchObject({ status: "connecting", org: { id: "a" }, projectsLoaded: true, projects: [{ id: "saved-p" }], sessions: [{ id: "s0" }] });
		// Nothing is saved from the saved board itself.
		expect(fixtures.saveBoard).not.toHaveBeenCalled();

		await act(async () => { answerMe(me("a")); await flush(); });
		expect(latest).toMatchObject({ status: "ready", projects: [{ id: "a-p" }], sessions: [] });
		expect(fixtures.saveBoard).toHaveBeenLastCalledWith(expect.objectContaining({ account: "u1", org: org("a"), projects: [project("a-p", "a")], sessions: [] }));
	});

	it("drops a saved board of another organization once sign-in resolves", async () => {
		fixtures.savedBoard = { account: "u1", savedAt: 1, me: me("old"), org: org("old"), projects: [project("old-p", "old")], sessions: [] };
		let answerMe!: (value: CloudMe) => void;
		fixtures.client.getMe.mockImplementationOnce(() => new Promise((resolve) => { answerMe = resolve; }));
		await mount();
		expect(latest?.org?.id).toBe("old");
		await act(async () => { answerMe(me("a")); await flush(); });
		expect(latest).toMatchObject({ org: { id: "a" }, projects: [{ id: "a-p" }] });
	});

	it("leaves the live workspace alone when the saved board is read after it", async () => {
		let readBoard!: (value: unknown) => void;
		fixtures.savedBoard = new Promise((resolve) => { readBoard = resolve; });
		await mount();
		await act(async () => { readBoard({ account: "u1", savedAt: 1, me: me("a"), org: org("a"), projects: [project("saved-p", "a")], sessions: [] }); await flush(); });
		expect(latest?.projects).toEqual([project("a-p", "a")]);
	});

	it("drops the old organization's projects, and its loads still out, when it resolves to another", async () => {
		await mount();
		expect(latest).toMatchObject({ status: "ready", org: { id: "a" }, projects: [{ id: "a-p" }] });

		// A refresh of "a"'s projects is still out when a 403 re-resolves to "b".
		let finishOld!: (value: unknown) => void;
		fixtures.client.listProjects.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
		const stale = latest!.refreshProjects();
		let finishSessions!: (value: unknown) => void;
		fixtures.client.listSessions.mockImplementationOnce(() => new Promise((resolve) => { finishSessions = resolve; }));
		const pending = latest!.refreshSessions();
		act(() => latest!.upsertSession({ id: "only-a" } as CloudSession));
		fixtures.client.getMe.mockImplementation(async () => me("b"));
		await reResolve();
		expect(latest).toMatchObject({ org: { id: "b" }, projects: [{ id: "b-p" }] });

		await act(async () => { finishOld(page([project("a-p", "a")])); await stale; await flush(); });
		await act(async () => { finishSessions(page([{ id: "stale" }])); await pending; });
		expect(latest?.projects).toEqual([project("b-p", "b")]);
		expect(latest?.sessions).toEqual([]);
	});

	it("shares a board read through pagination and preserves newer edits when the last page lands", async () => {
		await mount();
		let finish!: (value: unknown) => void;
		fixtures.client.listSessions.mockClear()
			.mockResolvedValueOnce({ items: [{ id: "old" }], page: { hasMore: true, nextCursor: "next" } })
			.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
		const pending = latest!.refreshSessions();
		await act(flush);
		const current = { id: "s1", displayName: "new" } as CloudSession;
		let leave!: () => void;
		act(() => { leave = latest!.watch(); });
		await act(async () => {
			latest!.upsertSession(current);
			finish(page([{ id: "s1", displayName: "stale" }]));
			await pending;
			leave();
		});
		expect(latest?.sessions).toEqual([current, { id: "old" }]);
		expect(fixtures.client.listSessions).toHaveBeenCalledTimes(2);
		await act(async () => { await latest!.refreshSessions(); });
		expect(latest?.sessions).toEqual([]);
	});

	it("revalidates each page independently and starts another account in the same organization cold", async () => {
		const first = { items: [{ id: "old" }], page: { hasMore: true, nextCursor: "next" } };
		const second = page([{ id: "older" }]);
		fixtures.client.listSessions.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
		await mount();
		fixtures.client.listSessions.mockClear().mockResolvedValueOnce(first).mockResolvedValueOnce(page([{ id: "changed" }]));
		await act(async () => { await latest!.refreshSessions(); });
		expect(fixtures.client.listSessions.mock.calls[0][1].previous).toBe(first);
		expect(fixtures.client.listSessions.mock.calls[1][1].previous).toBe(second);
		expect(latest?.sessions.map((session) => session.id)).toEqual(["old", "changed"]);
		fixtures.client.listSessions.mockClear().mockResolvedValueOnce(page([{ id: "other-account" }]));
		await act(async () => { fixtures.accountChanged?.({ id: "u2", email: "v@example.com" }); await flush(); });
		expect(fixtures.client.listSessions.mock.calls[0][1].previous).toBeUndefined();
		expect(latest?.sessions.map((session) => session.id)).toEqual(["other-account"]);
	});

	it("cancels a superseded session read and ignores a late response even when the transport completes it", async () => {
		await mount();
		let finish!: (value: unknown) => void;
		fixtures.client.listSessions.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
			.mockResolvedValueOnce(page([{ id: "fresh" }]));
		const pending = latest!.refreshSessions();
		const signal = fixtures.client.listSessions.mock.lastCall![1].signal;
		await act(async () => { await latest!.refreshSessions(); });
		expect(signal.aborted).toBe(true);
		await act(async () => { finish(page([{ id: "old" }])); await pending; });
		expect(latest?.sessions).toEqual([{ id: "fresh" }]);
	});

	it("drops a removed shared session's people and role even if a participant read finishes later", async () => {
		const people = { sessions: [{ sessionId: "remote", participants: [{ userId: "u1", role: "editor", name: "U", present: true, state: "idle" }] }] };
		const shares = vi.fn(async () => ({ shared: [{ project: { ...project("p", "b"), updatedAt: "2026-12-01" } }] }));
		const participants = vi.fn(async () => people);
		Object.assign(fixtures.client, {
			listSharedProjects: shares,
			listSharedProjectSessions: async () => ({ sessions: [{ id: "remote", projectId: "p", updatedAt: "2026-12-01" }] }),
			listSessionParticipants: participants,
		});
		let observer: ReactTestRenderer | undefined;
		let displayed: ReturnType<typeof useSessionPeople>;
		function Row() {
			displayed = useSessionPeople("remote");
			return null;
		}
		try {
			await mount();
			await act(async () => { observer = create(createElement(Row)); });
			expect(latest?.sharedAccess.remote?.role).toBe("editor");
			expect(displayed?.[0]?.userId).toBe("u1");
			const delayed = Promise.withResolvers<typeof people>();
			participants.mockImplementationOnce(() => delayed.promise);
			shares.mockResolvedValueOnce({ shared: [] });
			let refresh!: Promise<void>;
			await act(async () => { refresh = latest!.refreshShared(); await flush(); });
			expect(latest?.shared).toEqual([]);
			expect(displayed?.length ?? 0).toBe(0);
			await act(async () => { delayed.resolve(people); await refresh; });
			expect(latest?.sharedAccess.remote).toBeUndefined();
			expect(displayed?.length ?? 0).toBe(0);
		} finally {
			act(() => observer?.unmount());
			clearSessionPeople();
		}
	});

	it("keeps visible and shared sessions live while discovering new shares offscreen on the idle cadence", async () => {
		vi.useFakeTimers();
		const all = ["known", "other", "visible"];
		let row!: ReactTestRenderer;
		let writer: string | undefined;
		function Row({ id }: { id: string }) {
			writer = useSessionPeople(id)?.[0]?.state;
			return null;
		}
		try {
			fixtures.polling = true;
			fixtures.client.listSessions.mockImplementation(async () => page(all.map((id) => ({ id }))));
			let shared = ["known"];
			const participants = vi.fn(async (_org: string, ids: string[]) => ({
				sessions: ids.filter((id) => shared.includes(id)).map((sessionId) => ({
					sessionId, participants: [{ userId: "other", state: "working" }],
				})),
			}));
			fixtures.client.listSessionParticipants = participants;
			await mount();
			await act(async () => { latest!.watch(); row = create(<Row id="visible" />); });
			expect(participants.mock.lastCall?.[1]).toEqual(all);
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			expect(participants.mock.lastCall?.[1]).toEqual(["known", "visible"]);
			shared = ["other"];
			act(() => row.update(<Row id="other" />));
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			expect(writer).toBe("working");
			expect(participants.mock.lastCall?.[1]).toEqual(["known", "other"]);
			await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
			expect(participants.mock.lastCall?.[1]).toEqual(all);
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			expect(participants.mock.lastCall?.[1]).toEqual(["other"]);
			shared = [];
			await act(async () => { fixtures.appState.forEach((listener) => listener("active")); await flush(); });
			expect(participants.mock.lastCall?.[1]).toEqual(all);
			expect(writer).toBeUndefined();
		} finally {
			act(() => row?.unmount());
			clearSessionPeople();
			vi.useRealTimers();
		}
	});

	it("keeps the live poll across tab handoffs and reads immediately after leaving the board", async () => {
		vi.useFakeTimers();
		try {
			fixtures.polling = true;
			let name = "First";
			fixtures.client.listSessions.mockImplementation(async () => page([{ id: "s1", displayName: name }]));
			await mount();
			let leave!: () => void;
			await act(async () => { leave = latest!.watch(); });
			const previous = latest!.sessions;
			fixtures.client.listSessions.mockClear();
			await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
			await act(async () => { leave(); leave = latest!.watch(); });
			expect(fixtures.client.listSessions).not.toHaveBeenCalled();
			await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
			expect(fixtures.client.listSessions).toHaveBeenCalledTimes(1);
			expect(latest!.sessions).toBe(previous);
			name = "Updated";
			await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
			expect(latest!.sessions[0]?.displayName).toBe("Updated");
			act(() => leave());
			name = "Returned";
			await act(async () => { leave = latest!.watch(); });
			expect(latest!.sessions[0]?.displayName).toBe("Returned");
			act(() => leave());
		} finally {
			vi.useRealTimers();
		}
	});

	it("reads the projects and the caller's standalone agents apart, and keeps each project once", async () => {
		const agent = { ...project("a-agent", "a"), standaloneAgent: true } as CloudProject;
		fixtures.client.listProjects.mockImplementation(async (orgId: string, list: { standaloneAgents?: string } = {}) =>
			list.standaloneAgents === "only" ? page([agent]) : page([project(`${orgId}-p`, orgId)]));
		await mount();
		expect(fixtures.client.listProjects.mock.calls.map((call) => call[1]?.standaloneAgents)).toEqual(["exclude", "only"]);
		expect(latest?.projects.map((item) => item.id)).toEqual(["a-p", "a-agent"]);

		// A control plane without agents ignores the filter and lists every project in both reads.
		fixtures.client.listProjects.mockImplementation(async (orgId: string) => page([project(`${orgId}-p`, orgId)]));
		await act(async () => { await latest!.refreshProjects(); await flush(); });
		expect(latest?.projects.map((item) => item.id)).toEqual(["a-p"]);
	});

	it("lists a project the phone just created before the next read", async () => {
		await mount();
		const agent = { ...project("a-agent", "a"), standaloneAgent: true } as CloudProject;
		act(() => latest!.upsertProject(agent));
		expect(latest?.projects.map((item) => item.id)).toEqual(["a-p", "a-agent"]);
		act(() => latest!.upsertProject({ ...agent, displayName: "renamed" }));
		expect(latest?.projects).toHaveLength(2);
		expect(latest?.projects[1].displayName).toBe("renamed");
	});

	it("keeps a project put in the list during a read that started before it, and lets a later read drop it", async () => {
		await mount();
		const agent = { ...project("a-agent", "a"), standaloneAgent: true } as CloudProject;
		// Both halves of a refresh are out when the agent's project goes in.
		const finish: Array<(value: unknown) => void> = [];
		fixtures.client.listProjects.mockImplementation(() => new Promise((resolve) => { finish.push(resolve); }));
		const stale = latest!.refreshProjects();
		act(() => latest!.upsertProject(agent));
		await act(async () => { finish.forEach((resolve) => resolve(page([project("a-p", "a")]))); await stale; await flush(); });
		expect(latest?.projects.map((item) => item.id)).toEqual(["a-p", "a-agent"]);

		// A read that started after it answers for it: deleted meanwhile, it goes.
		fixtures.client.listProjects.mockImplementation(async (orgId: string) => page([project(`${orgId}-p`, orgId)]));
		await act(async () => { await latest!.refreshProjects(); await flush(); });
		expect(latest?.projects.map((item) => item.id)).toEqual(["a-p"]);
	});

	it("drops a project read that lands after a newer one, so it can't undo the newer read", async () => {
		await mount();
		const agent = { ...project("a-agent", "a"), standaloneAgent: true } as CloudProject;
		// Read A starts before the agent exists.
		const finishA: Array<(value: unknown) => void> = [];
		fixtures.client.listProjects.mockImplementation(() => new Promise((resolve) => { finishA.push(resolve); }));
		const readA = latest!.refreshProjects();
		act(() => latest!.upsertProject(agent));
		// Read B starts after it, lists it, and lands first.
		fixtures.client.listProjects.mockImplementation(async (orgId: string, list: { standaloneAgents?: string } = {}) =>
			list.standaloneAgents === "only" ? page([agent]) : page([project(`${orgId}-p`, orgId)]));
		await act(async () => { await latest!.refreshProjects(); await flush(); });
		expect(latest?.projects.map((item) => item.id)).toEqual(["a-p", "a-agent"]);
		// Read A lands last, without the agent: it is out of date.
		await act(async () => { finishA.forEach((resolve) => resolve(page([project("a-p", "a")]))); await readA; await flush(); });
		expect(latest?.projects.map((item) => item.id)).toEqual(["a-p", "a-agent"]);
	});

	it("ignores the failure of a project read that lands after a newer one succeeded", async () => {
		await mount();
		const failA: Array<(cause: unknown) => void> = [];
		fixtures.client.listProjects.mockImplementation(() => new Promise((_resolve, reject) => { failA.push(reject); }));
		const readA = latest!.refreshProjects();
		fixtures.client.listProjects.mockImplementation(async (orgId: string) => page([project(`${orgId}-p`, orgId)]));
		await act(async () => { await latest!.refreshProjects(); await flush(); });
		await act(async () => { failA.forEach((reject) => reject(new Error("offline"))); await readA; await flush(); });
		expect(latest).toMatchObject({ projectsError: null, error: null, projects: [{ id: "a-p" }] });
	});

	it("keeps why the connections did not load until they do, whatever else is read since", async () => {
		fixtures.client.listProviderConnections.mockRejectedValueOnce(new Error("offline"));
		await mount();
		await act(async () => { await latest!.refreshSessions(); await flush(); });
		expect(latest).toMatchObject({ error: null, connectionsLoaded: false, connectionsError: expect.any(String) });
		await act(async () => { await latest!.refresh(); await flush(); });
		expect(latest).toMatchObject({ connectionsLoaded: true, connectionsError: null });
	});

	it("reads the projects again when a polled session names one it hasn't read, once per project", async () => {
		await mount();
		const reads = () => fixtures.client.listProjects.mock.calls.length;
		const before = reads();
		// An agent started on another device: its session comes before its project.
		const agent = { ...project("a-agent", "a"), standaloneAgent: true } as CloudProject;
		fixtures.client.listProjects.mockImplementation(async (orgId: string, list: { standaloneAgents?: string } = {}) =>
			list.standaloneAgents === "only" ? page([agent]) : page([project(`${orgId}-p`, orgId)]));
		fixtures.client.listSessions.mockImplementation(async () => page([{ id: "s1", projectId: "a-agent" }]));
		await act(async () => { await latest!.refreshSessions(); await flush(); });
		expect(reads()).toBe(before + 2);
		expect(latest?.projects.map((item) => item.id)).toEqual(["a-p", "a-agent"]);

		// Known now: the next poll reads no projects.
		await act(async () => { await latest!.refreshSessions(); await flush(); });
		expect(reads()).toBe(before + 2);

		// A project that never lists (a session shared from elsewhere) costs one read, not one per poll.
		fixtures.client.listSessions.mockImplementation(async () => page([{ id: "s1", projectId: "a-agent" }, { id: "s2", projectId: "elsewhere" }]));
		await act(async () => { await latest!.refreshSessions(); await flush(); });
		await act(async () => { await latest!.refreshSessions(); await flush(); });
		expect(reads()).toBe(before + 4);
	});

	it("shows an orchestrator's new name as soon as the app comes back to the front", async () => {
		const named = (name: string) => ({ ...project("a-p", "a"), identity: { name } }) as unknown as CloudProject;
		fixtures.polling = true;
		fixtures.client.listProjects.mockImplementation(async () => page([named("Old")]));
		await mount();
		let finish!: (value: unknown) => void;
		fixtures.client.listSessions.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
			.mockResolvedValueOnce(page([{ id: "fresh" }]));
		const pending = latest!.refreshSessions();
		fixtures.client.listProjects.mockImplementation(async () => page([named("New")]));
		await act(async () => { fixtures.appState.forEach((listener) => listener("active")); await flush(); });
		expect(latest?.projects).toMatchObject([{ identity: { name: "New" } }]);
		await act(async () => { finish(page([{ id: "before" }])); await pending; });
		expect(latest?.sessions).toEqual([{ id: "fresh" }]);
	});

	it("tries the project read again on a later poll when it failed", async () => {
		await mount();
		const reads = () => fixtures.client.listProjects.mock.calls.length;
		const before = reads();
		fixtures.client.listSessions.mockImplementation(async () => page([{ id: "s1", projectId: "a-agent" }]));
		fixtures.client.listProjects.mockImplementation(async () => { throw new Error("offline"); });
		await act(async () => { await latest!.refreshSessions(); await flush(); });
		expect(reads()).toBe(before + 2);

		// Back online: the next poll reads the projects again, and finds the agent.
		const agent = { ...project("a-agent", "a"), standaloneAgent: true } as CloudProject;
		fixtures.client.listProjects.mockImplementation(async (orgId: string, list: { standaloneAgents?: string } = {}) =>
			list.standaloneAgents === "only" ? page([agent]) : page([project(`${orgId}-p`, orgId)]));
		await act(async () => { await latest!.refreshSessions(); await flush(); });
		expect(reads()).toBe(before + 4);
		expect(latest?.projects.map((item) => item.id)).toEqual(["a-p", "a-agent"]);
	});

	it("drops a scoped write that lands after the organization changed", async () => {
		await mount();
		const agent = { ...project("a-agent", "a"), standaloneAgent: true } as CloudProject;
		const session = { id: "s-a", orgId: "a", projectId: "a-agent" } as never;
		// Same organization: the writes land.
		act(() => { const writes = latest!.scoped(); writes.upsertProject(agent); writes.upsertSession(session); });
		expect(latest?.projects.map((item) => item.id)).toEqual(["a-p", "a-agent"]);
		expect(latest?.sessions.map((item) => item.id)).toEqual(["s-a"]);

		// Taken in "a", then a 403 re-resolves to "b" before the create answers.
		const late = latest!.scoped();
		fixtures.client.getMe.mockImplementation(async () => me("b"));
		await reResolve();
		expect(latest?.org?.id).toBe("b");
		act(() => { late.upsertProject({ ...agent, id: "a-agent-2" }); late.upsertSession({ id: "s-a-2", orgId: "a", projectId: "a-agent-2" } as never); });
		expect(latest?.projects.map((item) => item.id)).toEqual(["b-p"]);
		expect(latest?.sessions).toEqual([]);
	});

	it("comes back to ready when retried from an error, though it kept its organization", async () => {
		await mount();
		fixtures.client.getMe.mockImplementation(async () => { throw new Error("offline"); });
		await reResolve();
		expect(latest).toMatchObject({ status: "error", org: { id: "a" } });

		fixtures.client.getMe.mockImplementation(async () => me("a"));
		await act(async () => { await latest!.refresh(); await flush(); });
		expect(latest?.status).toBe("ready");
	});

	it("stops Cloud pushing to this phone on sign-out even when no organization was resolved", async () => {
		fixtures.client.getMe.mockImplementation(async () => { throw new Error("offline"); });
		await mount();
		expect(latest).toMatchObject({ status: "error", org: null });
		await act(async () => { await latest!.signOut(); });
		expect(fixtures.unregister).toHaveBeenCalledOnce();
		expect(fixtures.signOutOfAccount).toHaveBeenCalledOnce();
	});

	it("stays signed in when the push registration couldn't be removed, unless told to sign out anyway", async () => {
		fixtures.unregister.mockImplementation(async () => false);
		await mount();
		await act(async () => { await expect(latest!.signOut()).rejects.toBeInstanceOf(CloudPushRemovalError); });
		expect(fixtures.signOutOfAccount).not.toHaveBeenCalled();
		await act(async () => { await latest!.signOut({ keepPush: true }); });
		expect(fixtures.signOutOfAccount).toHaveBeenCalledOnce();
	});

	// Notifications just allowed in Settings, or a choice Cloud didn't take:
	// a refresh registers again, as connecting does.
	it("registers with Cloud again on refresh", async () => {
		await mount();
		const before = fixtures.register.mock.calls.length;
		await act(async () => { await latest!.refresh(); await flush(); });
		expect(fixtures.register.mock.calls.length).toBe(before + 1);
	});

	it("doesn't register with Cloud for a refresh that finishes after sign-out", async () => {
		await mount();
		let release!: () => void;
		fixtures.client.listSessions.mockImplementation(() => new Promise((resolve) => { release = () => resolve(page([])); }));
		const before = fixtures.register.mock.calls.length;
		let refreshed!: Promise<void>;
		await act(async () => { refreshed = latest!.refresh(); await flush(); });
		await act(async () => { await latest!.signOut(); await flush(); });
		await act(async () => { fixtures.accountChanged?.(null); await flush(); });
		await act(async () => { release(); await refreshed; await flush(); });
		expect(fixtures.register.mock.calls.length).toBe(before);
	});

	it("stops a registration not yet sent once Cloud is muted", async () => {
		const { setHostMuted, resetNotificationPreferencesForTests } = await import("../notificationPreferences");
		const seen: Array<{ cancelled?: () => boolean }> = [];
		fixtures.register.mockImplementation(async (_client: unknown, options: { cancelled?: () => boolean }) => {
			seen.push(options);
			return { ok: true };
		});
		try {
			await mount();
			expect(seen[0]?.cancelled?.()).toBe(false);
			await act(async () => { setHostMuted("orchestrator-cloud", true); await flush(); });
			expect(seen[0]?.cancelled?.()).toBe(true);
			expect(seen.at(-1)?.cancelled?.()).toBe(false);
		} finally {
			resetNotificationPreferencesForTests();
		}
	});

	it("stops a Cloud registration still retrying when the account changes or goes, not when it stays", async () => {
		fixtures.retrying = [];
		await mount();
		// Connecting again would start a newer registration of its own; held, only the account change acts.
		fixtures.client.getMe.mockImplementation(() => new Promise(() => {}));
		const run = fixtures.retrying.at(-1)!;
		await act(async () => { fixtures.accountChanged?.({ id: "u1", email: "u@example.com" }); await flush(); });
		expect(run.cancelled()).toBe(false);
		await act(async () => { fixtures.accountChanged?.({ id: "u2", email: "v@example.com" }); await flush(); });
		expect(run.cancelled()).toBe(true);
	});

	it("stops a Cloud registration still retrying when the account signs out", async () => {
		await mount();
		const run = fixtures.retrying.at(-1)!;
		await act(async () => { fixtures.accountChanged?.(null); await flush(); });
		expect(run.cancelled()).toBe(true);
	});

	// Push devices belong to the account: a workspace that didn't load still
	// sends the Cloud mute.
	it("sends a Cloud mute while the workspace couldn't load", async () => {
		const { setHostMuted, resetNotificationPreferencesForTests } = await import("../notificationPreferences");
		fixtures.client.getMe.mockImplementation(async () => { throw new Error("offline"); });
		try {
			await mount();
			expect(latest!.status).toBe("error");
			const before = fixtures.register.mock.calls.length;
			await act(async () => { setHostMuted("orchestrator-cloud", true); await flush(); });
			expect(fixtures.register.mock.calls.length).toBe(before + 1);
		} finally {
			resetNotificationPreferencesForTests();
		}
	});

	// Sign-out stopped the Cloud sync; staying signed in, it starts again, so a
	// mute the removal didn't land is still tried until Cloud takes it.
	it("starts the Cloud sync again when sign-out couldn't remove the registration", async () => {
		await mount();
		const before = fixtures.register.mock.calls.length;
		fixtures.unregister.mockImplementation(async () => false);
		await act(async () => { await expect(latest!.signOut()).rejects.toBeInstanceOf(CloudPushRemovalError); await flush(); });
		expect(fixtures.register.mock.calls.length).toBe(before + 1);
	});

	it("doesn't start the Cloud sync again for an expired session, or after signing out", async () => {
		await mount();
		const before = fixtures.register.mock.calls.length;
		fixtures.accountState = { kind: "expired", account: { id: "u1", email: "u@example.com" } };
		await act(async () => { await expect(latest!.signOut()).rejects.toBeInstanceOf(CloudPushRemovalError); await flush(); });
		await act(async () => { await latest!.signOut({ keepPush: true }); await flush(); });
		expect(fixtures.register.mock.calls.length).toBe(before);
	});

	// Connecting registers the phone without waiting for it. Were that request
	// to land after sign-out removed the registration, the phone would be
	// registered again and keep getting the old account's notifications.
	it("lets a registration still out land before sign-out removes it", async () => {
		const order: string[] = [];
		let land!: () => void;
		fixtures.register.mockImplementation(() => new Promise((resolve) => { land = () => { order.push("registered"); resolve({ ok: true }); }; }));
		fixtures.unregister.mockImplementation(async () => { order.push("removed"); return true; });
		await mount();
		const signingOut = latest!.signOut();
		await flush();
		expect(order).toEqual([]);
		land();
		await signingOut;
		expect(order).toEqual(["registered", "removed"]);
		expect(fixtures.signOutOfAccount).toHaveBeenCalledOnce();
	});

	// The wait for it is bounded, though: a registration that never ends (an
	// FCM or Expo request nobody answers) must not keep Sign out spinning.
	it("signs out even when a registration never ends", async () => {
		fixtures.register.mockImplementation(() => new Promise(() => {}));
		await mount();
		vi.useFakeTimers();
		try {
			let done = false;
			void latest!.signOut().then(() => { done = true; });
			await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
			expect(done).toBe(true);
			expect(fixtures.unregister).toHaveBeenCalledOnce();
			expect(fixtures.signOutOfAccount).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	// Once a registration is on its way to the control plane, the DELETE must
	// not overtake it, however long it takes: the wait ends only at its answer.
	it("waits for a registration already sent before removing it, past the cap", async () => {
		const order: string[] = [];
		fixtures.register.mockImplementation((_client: unknown, options: { sending?: () => void }) => new Promise((resolve) => {
			options.sending?.();
			setTimeout(() => { order.push("registered"); resolve({ ok: true }); }, 8_000);
		}));
		fixtures.unregister.mockImplementation(async () => { order.push("removed"); return true; });
		vi.useFakeTimers();
		try {
			await mount();
			let done = false;
			void latest!.signOut().then(() => { done = true; });
			await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
			expect(order).toEqual([]);
			expect(done).toBe(false);
			await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
			expect(order).toEqual(["registered", "removed"]);
			expect(done).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	// Muting Cloud starts another registration behind the one still out; that
	// one was sent, so sign-out still waits for it before removing the device.
	it("waits for an earlier sent registration when Cloud was muted after it", async () => {
		const { setHostMuted, resetNotificationPreferencesForTests } = await import("../notificationPreferences");
		const order: string[] = [];
		let calls = 0;
		fixtures.register.mockImplementation((_client: unknown, options: { sending?: () => void }) => {
			calls++;
			if (calls > 1) return Promise.resolve({ ok: false, reason: "unavailable" });
			return new Promise((resolve) => {
				options.sending?.();
				setTimeout(() => { order.push("registered"); resolve({ ok: true }); }, 8_000);
			});
		});
		fixtures.unregister.mockImplementation(async () => { order.push("removed"); return true; });
		vi.useFakeTimers();
		try {
			await mount();
			await act(async () => { setHostMuted("orchestrator-cloud", true); await flush(); });
			let done = false;
			void latest!.signOut().then(() => { done = true; });
			await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
			expect(order).toEqual([]);
			expect(done).toBe(false);
			await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
			expect(order).toEqual(["registered", "removed"]);
			expect(done).toBe(true);
		} finally {
			vi.useRealTimers();
			resetNotificationPreferencesForTests();
		}
	});

	// A permission grant starts another registration, queued behind the
	// connect's still on its way: sign-out waits for the one already sent, not
	// only the newest.
	it("waits for every registration already sent, not only the newest", async () => {
		const order: string[] = [];
		fixtures.register.mockImplementationOnce((_client: unknown, options: { sending?: () => void }) => new Promise((resolve) => {
			options.sending?.();
			setTimeout(() => { order.push("first registered"); resolve({ ok: true }); }, 8_000);
		}));
		fixtures.register.mockImplementationOnce(() => new Promise((resolve) => {
			setTimeout(() => resolve({ ok: false }), 1_000);
		}));
		fixtures.unregister.mockImplementation(async () => { order.push("removed"); return true; });
		vi.useFakeTimers();
		try {
			await mount();
			await act(async () => { fixtures.permissionGranted?.(); });
			expect(fixtures.retrying).toHaveLength(2);
			void latest!.signOut();
			await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
			expect(order).toEqual(["first registered", "removed"]);
		} finally {
			vi.useRealTimers();
		}
	});

	// A sign-in landing while sign-out waits clears `signingOut`; a registration
	// started before the sign-out must still see itself cancelled.
	it("keeps a registration from before sign-out cancelled when a sign-in lands meanwhile", async () => {
		let cancelled: (() => boolean) | undefined;
		fixtures.register.mockImplementationOnce((_client: unknown, options: { cancelled: () => boolean }) => {
			cancelled = options.cancelled;
			return new Promise(() => {});
		});
		vi.useFakeTimers();
		try {
			await mount();
			expect(cancelled?.()).toBe(false);
			void latest!.signOut();
			await act(async () => { fixtures.accountChanged?.({ id: "u2", email: "v@example.com" }); await vi.advanceTimersByTimeAsync(0); });
			expect(cancelled?.()).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	// Removal failed and the account stays signed in: the registration this
	// sign-out stopped is replaced, not lost until the next launch.
	it("registers again when sign-out stopped a registration and then couldn't remove the phone", async () => {
		fixtures.register.mockImplementationOnce((_client: unknown, options: { cancelled: () => boolean }) => new Promise((resolve) => {
			const poll = setInterval(() => { if (options.cancelled()) { clearInterval(poll); resolve({ ok: false }); } }, 100);
		}));
		fixtures.unregister.mockImplementation(async () => false);
		vi.useFakeTimers();
		try {
			await mount();
			expect(fixtures.register).toHaveBeenCalledTimes(1);
			let failed = false;
			void latest!.signOut().catch(() => { failed = true; });
			await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
			expect(failed).toBe(true);
			expect(fixtures.register).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	// Unsent Cloud drafts outlive a restart, but not the account that wrote them.
	it("forgets Cloud drafts when the account signs out or changes, not when the app opens", async () => {
		await mount();
		expect(fixtures.forgetDrafts).not.toHaveBeenCalled();
		await act(async () => { fixtures.accountChanged?.({ id: "u1", email: "u@example.com" }); await flush(); });
		expect(fixtures.forgetDrafts).not.toHaveBeenCalled();
		await act(async () => { fixtures.accountChanged?.({ id: "u2", email: "v@example.com" }); await flush(); });
		expect(fixtures.forgetDrafts).toHaveBeenCalledTimes(1);
		// With what the app kept across being closed while that account was signed in.
		expect(fixtures.forgetAccountState).toHaveBeenLastCalledWith("u1");
		await act(async () => { fixtures.accountChanged?.(null); await flush(); });
		expect(fixtures.forgetDrafts).toHaveBeenCalledTimes(2);
		expect(fixtures.forgetAccountState).toHaveBeenLastCalledWith("u2");
	});

	// No token, so the registration can't be removed: signing out would leave
	// the account's notifications coming. The person decides, knowing that.
	it("asks before signing an expired session out with its notifications still on", async () => {
		await mount();
		fixtures.accountState = { kind: "expired", account: { id: "u1", email: "u@example.com" } };
		await act(async () => { await expect(latest!.signOut()).rejects.toMatchObject({ name: "CloudPushRemovalError", expired: true }); });
		expect(fixtures.unregister).not.toHaveBeenCalled();
		expect(fixtures.signOutOfAccount).not.toHaveBeenCalled();
		await act(async () => { await latest!.signOut({ keepPush: true }); });
		expect(fixtures.unregister).not.toHaveBeenCalled();
		expect(fixtures.signOutOfAccount).toHaveBeenCalledOnce();
	});


	// The removal's own token refresh can find the session ended: that is the
	// same expired session, and the person is asked the same way.
	it("says the session expired when it ends during the removal", async () => {
		await mount();
		fixtures.unregister.mockImplementation(async () => {
			fixtures.accountState = { kind: "expired", account: { id: "u1", email: "u@example.com" } };
			return false;
		});
		await act(async () => { await expect(latest!.signOut()).rejects.toMatchObject({ name: "CloudPushRemovalError", expired: true }); });
		expect(fixtures.signOutOfAccount).not.toHaveBeenCalled();
	});

	// WorkOS ending the session is not the person leaving: their drafts wait
	// for them to sign in again, and go only if someone else signs in instead.
	it("keeps Cloud drafts through an expired session, for the same person only", async () => {
		await mount();
		await act(async () => { fixtures.accountChanged?.(null, { expired: true }); await flush(); });
		expect(latest?.status).toBe("signed-out");
		expect(fixtures.forgetDrafts).not.toHaveBeenCalled();
		await act(async () => { fixtures.accountChanged?.({ id: "u1", email: "u@example.com" }); await flush(); });
		expect(fixtures.forgetDrafts).not.toHaveBeenCalled();
		await act(async () => { fixtures.accountChanged?.(null, { expired: true }); await flush(); });
		await act(async () => { fixtures.accountChanged?.({ id: "u2", email: "v@example.com" }); await flush(); });
		expect(fixtures.forgetDrafts).toHaveBeenCalledOnce();
		expect(fixtures.forgetAccountState).toHaveBeenLastCalledWith("u1");
	});

	it("remembers whose session expired across a restart", async () => {
		fixtures.accountState = { kind: "expired", account: { id: "u1", email: "u@example.com" } };
		await mount();
		expect(latest?.status).toBe("signed-out");
		await act(async () => { fixtures.accountChanged?.({ id: "u2", email: "v@example.com" }); await flush(); });
		expect(fixtures.forgetAccountState).toHaveBeenLastCalledWith("u1");
	});

	// The clearing runs in the background: the next account's Cloud screens,
	// which draw a composer only once an organization is resolved, must not
	// read a draft the last account left before it is gone.
	it("holds the next account's workspace until the last account's drafts are gone", async () => {
		await mount();
		let cleared!: () => void;
		fixtures.forgetDrafts.mockImplementation(() => new Promise<void>((resolve) => { cleared = resolve; }));
		await act(async () => { fixtures.accountChanged?.({ id: "u2", email: "v@example.com" }); await flush(); });
		// The switch clears the organization; Cloud's screens show nothing without one.
		expect(latest?.org).toBeNull();
		await act(async () => { cleared(); await flush(); });
		expect(latest).toMatchObject({ status: "ready", org: { id: "a" } });
	});

	it("offers no Chat agents when the control plane doesn't say which run in Chat", async () => {
		fixtures.client.getMe.mockImplementation(async () => me("a", { chatHarnesses: undefined }));
		await mount();
		expect(latest?.chatHarnesses).toEqual([]);
	});

	it("runs nothing on a saved Grok login Cloud doesn't offer, but still lists it as saved", async () => {
		const login = (provider: string) => ({ id: provider, provider, label: "default", validationState: "valid" });
		const saved = [login("codex"), login("grok")];
		fixtures.client.listProviderConnections.mockImplementation(async () => ({ providerConnections: saved }));
		await mount();
		expect(latest?.connections).toEqual([login("codex")]);
		expect(latest?.savedConnections).toEqual(saved);

		fixtures.client.getMe.mockImplementation(async () => me("a", { chatHarnesses: ["codex", "grok"] }));
		await reResolve();
		expect(latest?.connections).toEqual(saved);
	});

	it("notices Cloud offering or withdrawing Grok when the app comes back or the logins are read again", async () => {
		fixtures.polling = true;
		await mount();
		expect(latest?.chatHarnesses).not.toContain("grok");

		fixtures.client.getMe.mockImplementation(async () => me("a", { chatHarnesses: ["codex", "grok"] }));
		await act(async () => { fixtures.appState.forEach((listener) => listener("active")); await flush(); });
		expect(latest?.chatHarnesses).toEqual(["codex", "grok"]);

		fixtures.client.getMe.mockImplementation(async () => me("a", { chatHarnesses: ["codex"] }));
		await act(async () => { await latest?.refreshConnections(); });
		expect(latest?.chatHarnesses).toEqual(["codex"]);
	});

	it("keeps the newest answer about what Cloud offers when an older read lands last", async () => {
		await mount();
		const answers: ((value: ReturnType<typeof me>) => void)[] = [];
		fixtures.client.getMe.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
		await act(async () => { fixtures.options?.onForbidden?.(); void latest?.refreshConnections(); void latest?.refreshConnections(); await flush(); });
		expect(answers).toHaveLength(3);
		await act(async () => { answers[2](me("a", { chatHarnesses: ["codex"] })); await flush(); });
		await act(async () => { answers[1](me("a", { chatHarnesses: ["codex", "grok"] })); await flush(); });
		await act(async () => { answers[0](me("a", { chatHarnesses: ["codex", "grok"] })); await flush(); });
		expect(latest?.chatHarnesses).toEqual(["codex"]);
	});
});
