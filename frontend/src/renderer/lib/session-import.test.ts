import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveProjectDefaults } from "./project-defaults";
import { importChats } from "./session-import";

const { postMock, getMock } = vi.hoisted(() => ({
	postMock: vi.fn(),
	getMock: vi.fn(),
}));

vi.mock("./api-client", () => ({
	apiClient: { POST: postMock, GET: getMock },
	apiErrorCode: (error: unknown) =>
		typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined,
}));

const projectBodies = () => postMock.mock.calls.filter(([path]) => path === "/api/v1/projects").map(([, init]) => (init as { body: unknown }).body);

describe("importChats", () => {
	beforeEach(() => {
		window.localStorage.clear();
		postMock.mockReset();
		getMock.mockReset();
		postMock.mockImplementation(async (path: string) =>
			path === "/api/v1/projects" ? { data: { project: { id: "p1" } } } : { data: { results: [] } },
		);
		getMock.mockResolvedValue({ data: { candidates: [] } });
	});

	it("starts projects imported during onboarding with the choices made there", async () => {
		saveProjectDefaults({ archiveOnMerge: true, review: false, assignedIssues: false, fixChecks: false, fixReviewComments: true, orchestratorAgent: "codex", workerAgent: "codex" });
		await importChats(new QueryClient(), "onboarding", [], ["/repos/one"]);
		expect(projectBodies()).toEqual([{
			path: "/repos/one",
			config: { worker: { agent: "codex" }, orchestrator: { agent: "codex" }, terminateOnPrMerge: true, autoInjectCI: false, autoInjectReview: true },
		}]);
	});

	it("leaves projects imported elsewhere, or with nothing chosen, on the daemon's defaults", async () => {
		await importChats(new QueryClient(), "onboarding", [], ["/repos/one"]);
		saveProjectDefaults({ archiveOnMerge: false });
		await importChats(new QueryClient(), "home_folders", [], ["/repos/two"]);
		expect(projectBodies()).toEqual([{ path: "/repos/one" }, { path: "/repos/two" }]);
	});

	it("waits for the project list before an onboarding import finishes, and only then", async () => {
		const settle: Array<() => void> = [];
		const deferRefresh = (client: QueryClient) =>
			vi.spyOn(client, "invalidateQueries").mockImplementation(() => new Promise<void>((resolve) => settle.push(resolve)));
		const onboarding = new QueryClient();
		deferRefresh(onboarding);
		let finished = false;
		const run = importChats(onboarding, "onboarding", [], ["/repos/one"]).then(() => { finished = true; });
		await vi.waitFor(() => expect(settle).toHaveLength(1));
		await Promise.resolve();
		expect(finished).toBe(false);
		settle[0]!();
		await run;
		expect(finished).toBe(true);

		// Elsewhere the list refreshes on its own time.
		const home = new QueryClient();
		deferRefresh(home);
		await importChats(home, "home_folders", [], ["/repos/two"]);
		expect(settle).toHaveLength(2);
	});

	it("stops waiting for the project list after five seconds", async () => {
		vi.useFakeTimers();
		try {
			const client = new QueryClient();
			vi.spyOn(client, "invalidateQueries").mockImplementation(() => new Promise<void>(() => undefined));
			let finished = false;
			const run = importChats(client, "onboarding", [], ["/repos/one"]).then(() => { finished = true; });
			await vi.advanceTimersByTimeAsync(4_900);
			expect(finished).toBe(false);
			await vi.advanceTimersByTimeAsync(200);
			await run;
			expect(finished).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});
