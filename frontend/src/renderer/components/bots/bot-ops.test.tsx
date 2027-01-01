import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "../../types/workspace";

type Reply = { error?: unknown };
const { api, cloud } = vi.hoisted(() => ({
	cloud: { userId: "me", listProjectRoutines: vi.fn(), pauseProjectRoutine: vi.fn(async () => ({ routines: [] })) },
	api: {
		routines: [] as { id: string; paused: boolean; scheduleText: string; timezone?: string }[],
		hosts: [] as (string | undefined)[],
		reads: 0,
		pauses: new Map<string, (reply: Reply) => void>(),
		repos: [] as { name: string; sourcePath: string; origin: string }[],
		removed: [] as string[],
		needsYou: [] as { id: string }[] | undefined,
	},
}));

vi.mock("../../lib/host-clients", () => ({
	clientForSessionHost: (hostId?: string) => ({
		GET: async (path: string) => {
			if (path.endsWith("/needs-you")) return api.needsYou ? { data: { items: api.needsYou } } : { error: { code: "ROUTE_NOT_FOUND" } };
			api.reads += 1;
			api.hosts.push(hostId);
			return { data: { routines: api.routines.map((routine) => ({ ...routine })) } };
		},
		DELETE: async (_path: string, { params }: { params: { path: { name: string } } }) => {
			api.removed.push(params.path.name);
			return {};
		},
		POST: (path: string, { params, body }: { params: { path: { routineId: string } }; body?: { name?: string } }) =>
			path.endsWith("/repos")
				? Promise.resolve({ error: body?.name ? { code: "PROJECT_REPO_ALREADY_ADDED", details: { name: "api" } } : { code: "PROJECT_REPO_NAME_TAKEN" } })
				: new Promise<Reply>((resolve) => api.pauses.set(params.path.routineId, resolve)),
	}),
}));
vi.mock("../../hooks/useProjectBot", () => ({
	projectReposQueryKey: () => ["repos"],
	useProjectRepos: () => ({ data: api.repos }),
	useSetOrchestratorIdentity: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: cloud, userId: cloud.userId }) }));
vi.mock("../../hooks/useCloudGitHubAppRepositories", () => ({ useCloudGitHubAppRepositories: () => ({ data: [] }) }));

import { routineScheduleText } from "../../../../../packages/shared/orchestrator/routine-schedule";
import { useProjectBotOps } from "./bot-ops";

const workspace = { id: "proj", name: "Project", sessions: [] } as unknown as WorkspaceSummary;

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function show(project = workspace, target = {}, queryClient = newClient()) {
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	return renderHook(() => useProjectBotOps(project, target).routines!, { wrapper });
}

const paused = (routines: { data?: { id: string; paused?: boolean }[] }) => Object.fromEntries((routines.data ?? []).map((routine) => [routine.id, routine.paused]));

describe("useProjectBotOps: pausing routines", () => {
	beforeEach(() => {
		api.routines = [{ id: "a", paused: false, scheduleText: "Every hour at :00" }, { id: "b", paused: false, scheduleText: "Every hour at :00" }];
		api.reads = 0;
		api.pauses.clear();
	});

	it("puts back only the refused routine while another pause is still saving, then re-reads once", async () => {
		const { result } = show();
		await waitFor(() => expect(result.current.data).toHaveLength(2));
		const readsBefore = api.reads;

		act(() => result.current.setPaused!("a", true));
		await waitFor(() => expect(api.pauses.has("a")).toBe(true));
		act(() => result.current.setPaused!("b", true));
		await waitFor(() => expect(api.pauses.has("b")).toBe(true));
		expect(paused(result.current)).toEqual({ a: true, b: true });
		expect(result.current.pausing).toEqual(["a", "b"]);

		// A is refused while B saves: A goes back, B keeps its new value and stays disabled.
		await act(async () => api.pauses.get("a")!({ error: new Error("refused") }));
		await waitFor(() => expect(result.current.pausing).toEqual(["b"]));
		expect(paused(result.current)).toEqual({ a: false, b: true });
		expect(api.reads).toBe(readsBefore);

		// B lands: the list is read again.
		api.routines = [{ id: "a", paused: false, scheduleText: "Every hour at :00" }, { id: "b", paused: true, scheduleText: "Every hour at :00" }];
		await act(async () => api.pauses.get("b")!({}));
		await waitFor(() => expect(api.reads).toBe(readsBefore + 1));
		expect(result.current.pausing).toEqual([]);
		expect(paused(result.current)).toEqual({ a: false, b: true });
	});
});

describe("useProjectBotOps: when routines run", () => {
	const inCloud = { ...workspace, kind: "cloud", cloudOrgId: "org-1", cloudOrchestratorMode: "v2" } as unknown as WorkspaceSummary;
	const original = process.env.TZ;
	beforeEach(() => { process.env.TZ = "Asia/Kolkata"; });
	afterEach(() => {
		if (original === undefined) delete process.env.TZ;
		else process.env.TZ = original;
	});

	it.each([
		["this computer", workspace, {}, undefined],
		["a remote machine", workspace, { hostId: "studio" }, "studio"],
		["Cloud", inCloud, { cloudOrgId: "org-1" }, undefined],
	])("says the same words and zones for %s, and never a cron expression", async (_place, project, target, host) => {
		const routines = [
			{ id: "own", paused: false, scheduleText: "Weekdays at 9:00 am", timezone: "Asia/Kolkata" },
			{ id: "server", paused: false, scheduleText: "Every day at 3:30 am", timezone: "UTC" },
			{ id: "older", paused: false, scheduleText: "*/15 9-17 * * 1-5", timezone: "America/New_York" },
		];
		api.routines = routines;
		api.hosts = [];
		cloud.listProjectRoutines.mockReset().mockResolvedValue({ routines });
		const { result } = show(project, target);
		await waitFor(() => expect(result.current.data?.map((r) => r.scheduleText)).toEqual([
			"Weekdays at 9:00 am", "Every day at 3:30 am (UTC)", "Custom schedule (America/New_York)",
		]));
		if ("cloudOrgId" in target) expect(cloud.listProjectRoutines).toHaveBeenCalled();
		else expect(api.hosts).toContain(host);
	});

	it.each([
		["Every day at 9:00 am", "Asia/Calcutta", "Every day at 9:00 am"],
		["Every 15 minutes", undefined, "Every 15 minutes"],
		["Every day at 9:00 am", "Asia/Colombo", "Every day at 9:00 am (Asia/Colombo)"],
		["Every day at 9:00 am (Asia/Kolkata)", "Asia/Kolkata", "Every day at 9:00 am"],
		["*/15 9-17 * jan-mar mon (UTC)", undefined, "Custom schedule (UTC)"],
		["Every day at 9:00 am", "Mars/Base", "Every day at 9:00 am (Mars/Base)"],
	])("shows %j in %s as %j to someone in India", (scheduleText, timezone, want) => {
		expect(routineScheduleText({ scheduleText, timezone })).toBe(want);
	});

	it("reads the zone an older daemon writes only into the text, once", async () => {
		api.routines = [
			{ id: "a", paused: false, scheduleText: "Every day at 9:00 am (Asia/Calcutta)" },
			{ id: "b", paused: false, scheduleText: "Every day at 9:00 am (Europe/London)" },
			{ id: "c", paused: false, scheduleText: "Every day at 9:00 am (Europe/London)", timezone: "Europe/London" },
			{ id: "d", paused: false, scheduleText: "0 9 * 1,6 *" },
		];
		const { result } = show();
		await waitFor(() => expect(result.current.data?.map((r) => r.scheduleText)).toEqual([
			"Every day at 9:00 am", "Every day at 9:00 am (Europe/London)", "Every day at 9:00 am (Europe/London)", "Custom schedule",
		]));
	});
});

it("keeps the repo the daemon matches to a wanted folder spelled another way, and removes the rest", async () => {
	api.repos = [{ name: "api", sourcePath: "/src/api", origin: "added" }, { name: "web", sourcePath: "/src/web", origin: "added" }];
	api.removed = [];
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={newClient()}>{children}</QueryClientProvider>;
	const { result } = renderHook(() => useProjectBotOps(workspace, {}), { wrapper });
	await act(async () => { await result.current.saveRepos(["/src/API"]); });
	expect(api.removed).toEqual(["web"]);
	api.repos = [];
});

describe("useProjectBotOps: what needs the user", () => {
	const session = (id: string, more = {}) => ({ id, title: id, status: "working", prs: [], ...more });
	const pr = (number: number, more = {}) => ({ url: `https://github.com/o/r/pull/${number}`, number, state: "open", ci: "passing", mergeability: "mergeable", review: "approved", reviewComments: false, ...more });
	const project = { ...workspace, sessions: [
		session("home", { kind: "orchestrator", status: "needs_input" }),
		session("asks", { status: "needs_input" }),
		session("ended", { status: "needs_input", isTerminated: true }),
		session("prs", { prs: [pr(1), pr(2, { review: "review_required", mergeability: "blocked" }), pr(3, { ci: "failing" }), pr(4, { reviewComments: true }), pr(5, { state: "merged" })] }),
	] } as unknown as WorkspaceSummary;
	const read = (target: object) => {
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={newClient()}>{children}</QueryClientProvider>;
		return renderHook(() => useProjectBotOps(project, target, "home").needsYou, { wrapper }).result;
	};
	const derived = [["question", "asks"], ["merge", "prs"], ["review", "prs"]];

	it("shows the daemon's list as it is", async () => {
		api.needsYou = [{ id: "b" }, { id: "a" }];
		const result = read({});
		await waitFor(() => expect(result.current).toEqual([{ id: "b" }, { id: "a" }]));
	});

	it("falls back to the session list on a host without the list, and in Cloud", async () => {
		api.needsYou = undefined;
		const older = read({ hostId: "old" });
		await waitFor(() => expect(older.current?.map((item) => [item.kind, item.sessionId])).toEqual(derived));
		expect(read({ cloudOrgId: "org-1" }).current?.map((item) => [item.kind, item.sessionId])).toEqual(derived);
		api.needsYou = [];
	});
});

describe("useProjectBotOps: a Cloud orchestrator's routines", () => {
	const target = { cloudOrgId: "org-1" };
	const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const away = here === "Asia/Tokyo" ? "Europe/Paris" : "Asia/Tokyo";
	const inCloud = { ...workspace, kind: "cloud", cloudOrgId: "org-1", cloudOrchestratorMode: "v2" } as unknown as WorkspaceSummary;

	beforeEach(() => {
		cloud.listProjectRoutines.mockReset().mockResolvedValue({
			routines: [
				{ id: "a", name: "Brief", scheduleText: "Every day at 9:00 am", timezone: here, paused: false },
				{ id: "b", name: "Away", scheduleText: "Every day at 9:00 am", timezone: away, paused: false },
				{ id: "c", name: "Morning brief", scheduleText: "Every day at 9:00 am", timezone: here, paused: false, objectiveManaged: true, runAs: "orchestrator" },
			],
		});
	});

	it("reads and pauses them in Cloud without the objective's own, naming a time zone that is not this computer's", async () => {
		const { result } = show(inCloud, target);
		await waitFor(() => expect(result.current.data?.map((r) => r.scheduleText)).toEqual(["Every day at 9:00 am", `Every day at 9:00 am (${away})`]));
		act(() => result.current.setPaused!("a", true));
		await waitFor(() => expect(cloud.pauseProjectRoutine).toHaveBeenCalledWith("org-1", "proj", "a", true));
	});

	it("shows a routine as this computer's own does: no zone when it is this one's other name, no next run while paused", async () => {
		const original = process.env.TZ;
		process.env.TZ = "Asia/Calcutta";
		cloud.listProjectRoutines.mockResolvedValue({
			routines: [
				{ id: "a", name: "Same", scheduleText: "Every day at 9:00 am", timezone: "Asia/Kolkata", paused: false, nextRunAt: "2026-12-23T03:30:00Z", lastRunAt: "2026-12-22T03:30:00Z", lastResult: "woke" },
				{ id: "b", name: "Paused", scheduleText: "Every day at 9:00 am", timezone: "Asia/Calcutta", paused: true, nextRunAt: "2026-12-23T03:30:00Z" },
				{ id: "c", name: "Unknown", scheduleText: "Every day at 9:00 am", timezone: "Mars/Base", paused: false },
			],
		});
		try {
			const { result } = show(inCloud, target);
			await waitFor(() => expect(result.current.data).toHaveLength(3));
			expect(result.current.data!.map((r) => r.scheduleText)).toEqual(["Every day at 9:00 am", "Every day at 9:00 am", "Every day at 9:00 am (Mars/Base)"]);
			expect(result.current.data!.map((r) => r.nextRunAt)).toEqual(["2026-12-23T03:30:00Z", undefined, undefined]);
			expect(result.current.data![0].lastResult).toBe("woke");
		} finally {
			if (original === undefined) delete process.env.TZ;
			else process.env.TZ = original;
		}
	});

	it("shows a guest who signs in next neither the last person's routines nor a pause switch", async () => {
		const queryClient = newClient();
		cloud.userId = "owner";
		const owner = show(inCloud, target, queryClient);
		await waitFor(() => expect(owner.result.current.data).toHaveLength(2));
		owner.unmount();
		cloud.userId = "guest";
		const guest = show({ ...inCloud, shared: { wholeProject: {} } } as unknown as WorkspaceSummary, target, queryClient);
		expect(guest.result.current.data).toBeUndefined();
		expect(guest.result.current.setPaused).toBeUndefined();
	});

	it("asks nothing for a guest or a V1 project", async () => {
		show({ ...inCloud, shared: { wholeProject: {} } } as unknown as WorkspaceSummary, target);
		show({ ...inCloud, cloudOrchestratorMode: "v1" } as unknown as WorkspaceSummary, target);
		await act(async () => undefined);
		expect(cloud.listProjectRoutines).not.toHaveBeenCalled();
	});
});
