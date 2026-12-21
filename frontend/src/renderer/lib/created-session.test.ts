import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { remoteSessionsQueryKey, remoteWorkspaceQueryKey, workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { publishCreatedSession, refreshAfterCreate } from "./created-session";

const get = vi.hoisted(() => vi.fn());
vi.mock("./api-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("./api-client")>()),
	apiClient: { GET: get },
}));

const session = (
	id: string,
	projectId: string,
	overrides: Partial<{ provisionState: "provisioning" | "ready" | "failed"; displayName: string }> = {},
) => ({
	id,
	projectId,
	kind: "worker",
	harness: "claude-code",
	displayName: "Fix the sidebar",
	status: "working",
	isTerminated: false,
	activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" },
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
	...overrides,
});

const project = { id: "proj", name: "Project", kind: "single_repo", path: "/repo", sessions: [] } as unknown as WorkspaceSummary;

describe("publishCreatedSession", () => {
	let queryClient: QueryClient;
	const listed = () => queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey);

	beforeEach(() => {
		queryClient = new QueryClient();
		get.mockReset();
	});

	it("reads the one new session into its project, once", async () => {
		queryClient.setQueryData(workspaceQueryKey, [project]);
		get.mockResolvedValue({ data: { session: session("proj-1", "proj") } });

		await publishCreatedSession(queryClient, "proj-1");
		await publishCreatedSession(queryClient, "proj-1");

		expect(listed()?.[0].sessions.map((item) => item.id)).toEqual(["proj-1"]);
	});

	it("adds the standalone workspace for the first session with no project", async () => {
		queryClient.setQueryData(workspaceQueryKey, [project]);

		await publishCreatedSession(queryClient, "s-1", undefined, session("s-1", "") as never);

		expect(get).not.toHaveBeenCalled();
		expect(listed()?.find((item) => item.id === STANDALONE_WORKSPACE_ID)?.sessions.map((item) => item.id)).toEqual(["s-1"]);
	});

	it("leaves an unloaded list alone and survives a failed read", async () => {
		get.mockRejectedValue(new Error("offline"));
		await publishCreatedSession(queryClient, "proj-1");
		expect(listed()).toBeUndefined();
	});

	it("does not invalidate or wait for the list read when the session is already listed", async () => {
		queryClient.setQueryData(workspaceQueryKey, [project]);
		await publishCreatedSession(queryClient, "proj-1", undefined, session("proj-1", "proj", { provisionState: "provisioning" }) as never);
		const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockReturnValue(new Promise(() => undefined));

		await refreshAfterCreate(queryClient, "proj-1");
		expect(invalidate).not.toHaveBeenCalled();
	});

	it("runs a corrective background refresh when publishing cancels an in-flight list read", async () => {
		queryClient.setQueryData(workspaceQueryKey, [project]);
		const inFlight = queryClient
			.fetchQuery({
				queryKey: workspaceQueryKey,
				queryFn: ({ signal }) =>
					new Promise<WorkspaceSummary[]>((_resolve, reject) => {
						signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
					}),
			})
			.catch(() => undefined);
		expect(queryClient.isFetching({ queryKey: workspaceQueryKey })).toBe(1);

		await publishCreatedSession(
			queryClient,
			"proj-1",
			undefined,
			session("proj-1", "proj", { provisionState: "provisioning" }) as never,
		);
		await inFlight;
		expect(listed()?.[0].sessions.map((item) => item.id)).toEqual(["proj-1"]);

		const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockReturnValue(new Promise(() => undefined));
		await refreshAfterCreate(queryClient, "proj-1");
		expect(invalidate).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledWith({ queryKey: workspaceQueryKey });

		await refreshAfterCreate(queryClient, "proj-1");
		expect(invalidate).toHaveBeenCalledTimes(1);
	});

	it("waits for the list read while a remote session view's list is stale", async () => {
		queryClient.setQueryData(remoteSessionsQueryKey("h"), [session("proj-1", "proj")]);
		queryClient.setQueryData(remoteWorkspaceQueryKey("h"), [project]);
		let finishRead = () => {};
		vi.spyOn(queryClient, "invalidateQueries").mockReturnValue(new Promise<void>((resolve) => (finishRead = resolve)));
		let done = false;

		const waiting = refreshAfterCreate(queryClient, "proj-1", "h").then(() => (done = true));
		await Promise.resolve();
		expect(done).toBe(false);
		finishRead();
		await waiting;
	});

	it.each(["ready", "failed"] as const)(
		"does not regress an already-%s session back to provisioning",
		async (provisionState) => {
			queryClient.setQueryData(workspaceQueryKey, [project]);
			await publishCreatedSession(
				queryClient,
				"proj-1",
				undefined,
				session("proj-1", "proj", { provisionState, displayName: "Settled name" }) as never,
			);
			await publishCreatedSession(
				queryClient,
				"proj-1",
				undefined,
				session("proj-1", "proj", { provisionState: "provisioning", displayName: "Stale name" }) as never,
			);

			expect(listed()?.[0].sessions).toHaveLength(1);
			expect(listed()?.[0].sessions[0]).toMatchObject({ id: "proj-1", provisionState, title: "Settled name" });

			queryClient.setQueryData(remoteSessionsQueryKey("h"), [
				session("proj-1", "proj", { provisionState, displayName: "Settled name" }),
			]);
			await publishCreatedSession(
				queryClient,
				"proj-1",
				"h",
				session("proj-1", "proj", { provisionState: "provisioning", displayName: "Stale name" }) as never,
			);
			expect(
				queryClient.getQueryData<Array<{ provisionState?: string; displayName?: string }>>(remoteSessionsQueryKey("h"))?.[0],
			).toMatchObject({
				provisionState,
				displayName: "Settled name",
			});
		},
	);
});
