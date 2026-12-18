import { describe, expect, it, vi } from "vitest";
import type { WorkspaceSession, WorkspaceSummary } from "../../../types/workspace";
import type { CloudCpOffering } from "../../cloud-cp/types";
import type { EntitlementSignal, SessionFitness } from "../types";
import { createFitnessReader, FITNESS_RETRY_MS, FITNESS_TTL_MS } from "../fitness";
import { emptyHistory } from "../history";
import { cloudAccountSignal } from "../signals/cloud-account";
import { configSignal } from "../signals/config";
import { entitlementSignal } from "../signals/entitlement";
import type { SignalEnvironment, SignalProvider } from "../signals/environment";
import { lidClosedSignal } from "../signals/lid-closed";
import { memorySignal } from "../signals/memory";
import { agentRequestsSignal, historySignal, remoteHostSignal, userEnabledSignal } from "../signals/misc";
import { powerSignal } from "../signals/power";
import { isGitHubRemote, projectsSignal } from "../signals/projects";
import { readSignals, SIGNAL_PROVIDERS, type SignalCache } from "../signals/registry";
import { runningLocalSessionsSignal } from "../signals/running-local-sessions";
import { sessionFact, sessionsSignal } from "../signals/sessions";
import { thermalSignal } from "../signals/thermal";
import { BURST_WINDOW_MS, workerBurstsSignal } from "../signals/worker-bursts";
import { MIN, NOW, session } from "./fixtures";

/** An org offering with only the fields a test reads. */
function offering(fields: Partial<CloudCpOffering>): CloudCpOffering {
	return fields as CloudCpOffering;
}

function ws(overrides: Partial<WorkspaceSession> & { id: string }): WorkspaceSession {
	return { workspaceId: "p1", workspaceName: "api", title: overrides.id, provider: "claude-code", status: "working", updatedAt: "2026-12-04T12:00:00Z", prs: [], kind: "worker", createdAt: new Date(NOW - 5 * MIN).toISOString(), ...overrides } as WorkspaceSession;
}

function env(overrides: Partial<SignalEnvironment> = {}): SignalEnvironment {
	return {
		projectRepos: {},
		movingSessionIds: new Set(),
		cloud: { cloudEnabled: true, signedIn: true, freeCloud: null },
		userEnabled: true,
		remoteHostInView: false,
		agentRequests: [],
		history: emptyHistory(),
		...overrides,
	};
}

const read = <K extends keyof import("../types").SignalValues>(provider: SignalProvider<K>, e: SignalEnvironment, signals = {}) => provider.read(e, { now: NOW, signals });

describe("signal providers", () => {
	it("registers each provider once, derived ones after what they read", () => {
		const ids = SIGNAL_PROVIDERS.map((provider) => provider.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.indexOf("sessions")).toBeLessThan(ids.indexOf("runningLocalSessions"));
		expect(ids.indexOf("sessions")).toBeLessThan(ids.indexOf("workerBursts"));
		for (const provider of SIGNAL_PROVIDERS) expect(provider.freshnessMs).toBeGreaterThanOrEqual(0);
	});

	it("memory: the main process reading, with macOS pressure when reported", async () => {
		const readSystemLoad = async () => ({ memory: { usedPct: 86, pressure: "warn" as const, source: "pressure" as const }, readAt: NOW });
		await expect(read(memorySignal, env({ readSystemLoad }))).resolves.toEqual({ usedPct: 86, pressure: "warn" });
		await expect(read(memorySignal, env({ readSystemLoad: async () => ({ memory: { usedPct: 40, source: "free" as const }, readAt: NOW }) }))).resolves.toEqual({ usedPct: 40 });
		await expect(read(memorySignal, env())).resolves.toBeUndefined();
	});

	it("power: powerMonitor for the source, the Battery API for level and charging", async () => {
		const readSystemLoad = async () => ({ memory: { usedPct: 1, source: "free" as const }, onBattery: true, readAt: NOW });
		await expect(read(powerSignal, env({ readSystemLoad, readBattery: async () => ({ level: 0.184, charging: false }) }))).resolves.toEqual({ onBattery: true, batteryPct: 18, charging: false });
		// Without powerMonitor's answer, not charging means on battery.
		await expect(read(powerSignal, env({ readBattery: async () => ({ level: 0.5, charging: false }) }))).resolves.toEqual({ onBattery: true, batteryPct: 50, charging: false });
		await expect(read(powerSignal, env({ readBattery: async () => { throw new Error("no battery api"); } }))).resolves.toEqual({ onBattery: undefined });
		await expect(read(powerSignal, env({ readBattery: async () => ({ level: 7, charging: true }) }))).resolves.toEqual({ onBattery: false, batteryPct: 100, charging: true });
	});

	it("thermal: from the main process when known", async () => {
		await expect(read(thermalSignal, env({ readSystemLoad: async () => ({ memory: { usedPct: 1, source: "free" as const }, thermal: "serious" as const, readAt: NOW }) }))).resolves.toBe("serious");
		await expect(read(thermalSignal, env())).resolves.toBeUndefined();
	});

	it("lid closed: the keep-awake setting", () => {
		expect(read(lidClosedSignal, env({ lidClosedKeepAwake: true }))).toBe(true);
		expect(read(lidClosedSignal, env())).toBeUndefined();
	});

	it("sessions: local facts, cloud projects left out", () => {
		const workspaces = [
			{ id: "p1", name: "api", path: "/x", sessions: [ws({ id: "o1", kind: "orchestrator", activity: { state: "active" } as WorkspaceSession["activity"] }), ws({ id: "w1", moveStarted: "m1" }), ws({ id: "w2", isTerminated: true })] },
			{ id: "c1", name: "cloud", path: "", kind: "cloud", sessions: [ws({ id: "cw", cloud: { orgId: "o" } })] },
			{ id: "r1", name: "remote", path: "/y", hostId: "host-2", sessions: [ws({ id: "rw" })] },
		] as WorkspaceSummary[];
		const facts = read(sessionsSignal, env({ workspaces, movingSessionIds: new Set(["w2"]) })) as ReturnType<typeof sessionFact>[];
		expect(facts.map((f) => f.id)).toEqual(["o1", "w1", "w2", "rw"]);
		expect(facts[0]).toMatchObject({ kind: "orchestrator", turnInProgress: true, running: true, startedAt: NOW - 5 * MIN });
		expect(facts[1]).toMatchObject({ moving: true, kind: "worker" });
		expect(facts[2]).toMatchObject({ running: false, moving: true });
		expect(facts[3]).toMatchObject({ remoteHost: true });
		expect(read(sessionsSignal, env())).toBeUndefined();
	});

	it("sessions: each local worker with the daemon's check of what it needs from this computer, read in one batch", async () => {
		const workspaces = [
			{ id: "p1", name: "api", path: "/x", sessions: [ws({ id: "o1", kind: "orchestrator" }), ws({ id: "w1" }), ws({ id: "w2", activity: { state: "active" } as WorkspaceSession["activity"] }), ws({ id: "w3", movedTo: { orgId: "o", sessionId: "s" } })] },
		] as WorkspaceSummary[];
		const readFitness = vi.fn(async () => new Map<string, SessionFitness>([["w1", { verdict: "block", touches: 2 }]]));
		const facts = (await read(sessionsSignal, env({ workspaces, readFitness }))) as ReturnType<typeof sessionFact>[];
		// Only workers that can move are checked; a turn starting or ending reads the check again.
		expect(readFitness).toHaveBeenCalledWith([{ id: "w1", stamp: "idle" }, { id: "w2", stamp: "turn" }], NOW);
		expect(facts.find((fact) => fact.id === "w1")?.fitness).toEqual({ verdict: "block", touches: 2 });
		expect(facts.find((fact) => fact.id === "w2")?.fitness).toBeUndefined();
		expect(facts.find((fact) => fact.id === "o1")?.fitness).toBeUndefined();
	});

	it("session facts: moved and cloud sessions are in cloud, a blocked turn is still a turn", () => {
		expect(sessionFact(ws({ id: "a", movedTo: { orgId: "o", sessionId: "s" } }), "p1", new Set())).toMatchObject({ inCloud: true, running: false });
		expect(sessionFact(ws({ id: "b", activity: { state: "blocked" } as WorkspaceSession["activity"] }), "p1", new Set()).turnInProgress).toBe(true);
		expect(sessionFact(ws({ id: "c", activity: { state: "waiting_input" } as WorkspaceSession["activity"] }), "p1", new Set()).turnInProgress).toBe(false);
		expect(sessionFact(ws({ id: "d", createdAt: "not a date" }), "p1", new Set()).startedAt).toBeUndefined();
		expect(sessionFact(ws({ id: "e", activity: { state: "exited" } as WorkspaceSession["activity"] }), "p1", new Set()).running).toBe(false);
		expect(sessionFact(ws({ id: "f", needsResume: true }), "p1", new Set()).running).toBe(false);
	});

	it("projects: a GitHub remote, none, or not known yet", () => {
		const workspaces = [{ id: "p1", sessions: [] }, { id: "p2", sessions: [] }, { id: "p3", sessions: [] }, { id: "c", kind: "cloud", sessions: [] }] as unknown as WorkspaceSummary[];
		const projectRepos = { p1: "git@github.com:acme/api.git", p2: "https://gitlab.com/acme/api" , };
		expect(read(projectsSignal, env({ workspaces, projectRepos: { ...projectRepos, p3: undefined as unknown as string } }))).toEqual([
			{ id: "p1", githubRemote: true },
			{ id: "p2", githubRemote: false },
			{ id: "p3" },
		]);
		expect(isGitHubRemote("https://github.com/acme/api")).toBe(true);
		expect(isGitHubRemote("")).toBe(false);
	});

	it("running local sessions: movable workers only", () => {
		const sessions = [session({ id: "o1", kind: "orchestrator" }), session({ id: "w1" }), session({ id: "w2", running: false }), session({ id: "w3", inCloud: true })];
		expect(read(runningLocalSessionsSignal, env(), { sessions })).toBe(1);
		expect(read(runningLocalSessionsSignal, env(), {})).toBeUndefined();
	});

	it("worker bursts: each orchestrator's recent workers, oldest first", () => {
		const sessions = [
			session({ id: "o1", kind: "orchestrator", startedAt: NOW - 600 * MIN }),
			session({ id: "o2", kind: "orchestrator", projectId: "p2", remoteHost: true }),
			session({ id: "w2", startedAt: NOW - MIN }),
			session({ id: "w1", startedAt: NOW - 2 * MIN }),
			session({ id: "old", startedAt: NOW - BURST_WINDOW_MS - 1 }),
			session({ id: "x", projectId: "p2", startedAt: NOW }),
		];
		expect(read(workerBurstsSignal, env(), { sessions })).toEqual([{ orchestratorId: "o1", projectId: "p1", workerIds: ["w1", "w2"] }]);
	});

	it("cloud account: cloud on, signed in, and whether the offering runs sessions", () => {
		expect(read(cloudAccountSignal, env({ cloud: { cloudEnabled: true, signedIn: true, orgId: "org", offering: offering({ providers: ["freestyle"] }), freeCloud: null } }))).toEqual({ cloudEnabled: true, signedIn: true, orgId: "org", offeringAvailable: true });
		expect(read(cloudAccountSignal, env({ cloud: { cloudEnabled: true, signedIn: true, offering: offering({ providers: [] }), freeCloud: null } }))).toMatchObject({ offeringAvailable: false });
		expect(read(cloudAccountSignal, env({ cloud: { cloudEnabled: false, signedIn: false, offering: offering({ providers: [] }), freeCloud: null } }))).toEqual({ cloudEnabled: false, signedIn: false });
	});

	it("entitlement: plan, the recommended plan on offer, and the free allowance", () => {
		const freeCloud = { enabled: true, eligible: true, minutesTotal: 60, minutesUsed: 0, minutesLeft: 60, exhausted: false, idlePauseMinutes: 5 };
		const billing = { enabled: true, exempt: false, plan: "free", entitled: false, billingMode: "self_serve" as const, plans: [{ name: "pro", id: "p", unitAmount: 5000, currency: "usd" }, { name: "Starter", id: "s", unitAmount: 2000, currency: "usd", interval: "month", trialDays: 7 }] };
		expect(read(entitlementSignal, env({ cloud: { cloudEnabled: true, signedIn: true, billing, freeCloud } }))).toEqual({
			entitled: false,
			billingMode: "self_serve",
			freeCloud,
			planOffer: { name: "Starter", unitAmount: 2000, currency: "usd", interval: "month", trialDays: 7 },
		});
		expect(read(entitlementSignal, env())).toEqual({ entitled: false, freeCloud: null });
	});

	it("entitlement signed out: the deployment's public free hour, as the onboarding badge shows it", () => {
		const signedOut = (publicFreeCloud?: { enabled: boolean; minutesTotal: number }) =>
			read(entitlementSignal, env({ cloud: { cloudEnabled: true, signedIn: false, freeCloud: null, ...(publicFreeCloud ? { publicFreeCloud } : {}) } })) as EntitlementSignal | undefined;
		expect(signedOut({ enabled: true, minutesTotal: 60 })?.freeCloud).toEqual({ enabled: true, eligible: true, minutesTotal: 60, minutesUsed: 0, minutesLeft: 60, exhausted: false, idlePauseMinutes: 0 });
		expect(signedOut({ enabled: false, minutesTotal: 0 })?.freeCloud).toBeNull();
		expect(signedOut()?.freeCloud).toBeNull();
		// Signed in, only the org's own allowance counts.
		expect((read(entitlementSignal, env({ cloud: { cloudEnabled: true, signedIn: true, freeCloud: null, publicFreeCloud: { enabled: true, minutesTotal: 60 } } })) as EntitlementSignal | undefined)?.freeCloud).toBeNull();
	});

	it("config, switch, remote host, requests and history pass through", () => {
		expect(read(configSignal, env({ cloud: { cloudEnabled: true, signedIn: true, offering: offering({ cloudSuggestions: { workersMin: 6 } }), freeCloud: null } }))).toMatchObject({ workersMin: 6, memoryUsedPct: 85 });
		expect(read(userEnabledSignal, env({ userEnabled: false }))).toBe(false);
		expect(read(remoteHostSignal, env({ remoteHostInView: true }))).toBe(true);
		const request = { id: "r", sessionId: "o", reason: "x", requestedAt: NOW };
		expect(read(agentRequestsSignal, env({ agentRequests: [request] }))).toEqual([request]);
		expect(read(historySignal, env())).toEqual(emptyHistory());
	});
});

describe("readSignals", () => {
	it("shares one main-process reading per cycle and caches by freshness", async () => {
		const readSystemLoad = vi.fn(async () => ({ memory: { usedPct: 70, source: "free" as const }, onBattery: false, thermal: "nominal" as const, readAt: NOW }));
		const cache: SignalCache = new Map();
		const first = await readSignals(env({ readSystemLoad }), { now: NOW, cache });
		expect(first.memory).toEqual({ usedPct: 70 });
		expect(first.power).toEqual({ onBattery: false });
		expect(readSystemLoad).toHaveBeenCalledTimes(1);
		await readSignals(env({ readSystemLoad }), { now: NOW + 5_000, cache });
		expect(readSystemLoad).toHaveBeenCalledTimes(1);
		await readSignals(env({ readSystemLoad }), { now: NOW + 11_000, cache });
		expect(readSystemLoad).toHaveBeenCalledTimes(2);
	});

	it("keeps a recent reading when a provider fails, then drops it", async () => {
		const cache: SignalCache = new Map();
		await readSignals(env({ readSystemLoad: async () => ({ memory: { usedPct: 70, source: "free" as const }, readAt: NOW }) }), { now: NOW, cache });
		const failing = env({ readSystemLoad: async () => { throw new Error("ipc down"); } });
		expect((await readSignals(failing, { now: NOW + 15_000, cache })).memory).toEqual({ usedPct: 70 });
		expect((await readSignals(failing, { now: NOW + 25_000, cache })).memory).toBeUndefined();
	});

	it("leaves a signal out when its provider has nothing", async () => {
		const out = await readSignals(env(), { now: NOW, cache: new Map() });
		expect(out.memory).toBeUndefined();
		expect(out.sessions).toBeUndefined();
		expect(out.config?.workersMin).toBe(4);
		expect(out.userEnabled).toBe(true);
	});

	it("reads a provider added to the list without other wiring", async () => {
		const custom: SignalProvider<"thermal"> = { id: "thermal", source: "renderer", freshnessMs: 0, read: () => "critical" };
		expect(await readSignals(env(), { now: NOW, cache: new Map(), providers: [custom] })).toEqual({ thermal: "critical" });
	});
});

describe("fitness reader", () => {
	const fit = (ids: readonly string[]) => new Map(ids.map((id): [string, SessionFitness] => [id, { verdict: "ok", touches: 0 }]));
	const idle = (...ids: string[]) => ids.map((id) => ({ id, stamp: "idle" }));

	it("reads, in one request, only the workers with no current check", async () => {
		const fetchFitness = vi.fn(async (ids: readonly string[]) => fit(ids));
		const reader = createFitnessReader(fetchFitness);
		await reader(idle("w1", "w2"), NOW);
		expect(fetchFitness).toHaveBeenCalledExactlyOnceWith(["w1", "w2"]);
		await reader(idle("w1", "w2"), NOW + FITNESS_TTL_MS - 1);
		expect(fetchFitness).toHaveBeenCalledTimes(1);
		// w2's turn started and w3 is new: just those two.
		const out = await reader([...idle("w1"), { id: "w2", stamp: "turn" }, ...idle("w3")], NOW + MIN);
		expect(fetchFitness).toHaveBeenLastCalledWith(["w2", "w3"]);
		expect([...out.keys()]).toEqual(["w1", "w2", "w3"]);
		// A check older than its time is read again.
		await reader(idle("w1"), NOW + FITNESS_TTL_MS);
		expect(fetchFitness).toHaveBeenLastCalledWith(["w1"]);
	});

	it("leaves a worker it could not read unchecked, and tries again a minute later", async () => {
		const fetchFitness = vi.fn(async (_ids: readonly string[]): Promise<Map<string, SessionFitness>> => {
			throw new Error("daemon unavailable");
		});
		const reader = createFitnessReader(fetchFitness);
		expect((await reader(idle("w1"), NOW)).size).toBe(0);
		await reader(idle("w1"), NOW + 10_000);
		expect(fetchFitness).toHaveBeenCalledTimes(1);
		fetchFitness.mockImplementation(async (ids) => fit(ids));
		expect((await reader(idle("w1"), NOW + FITNESS_RETRY_MS)).get("w1")).toEqual({ verdict: "ok", touches: 0 });
		expect(fetchFitness).toHaveBeenCalledTimes(2);
	});
});
