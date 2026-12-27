import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloudSessionsQueryKey, useCloudSessionsQuery } from "./useWorkspaceQuery";

const cloud = vi.hoisted(() => {
	const listSessions = vi.fn();
	// A control plane without ETags: every read is a full page.
	const listSessionsIfChanged = async (orgId: string, query: unknown) => ({ notModified: false, etag: null, page: await listSessions(orgId, query) });
	return { listSessions, listSessionsIfChanged, listSessionArtifacts: vi.fn() };
});
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: cloud, ready: true, baseUrl: "https://cp.test" }) }));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" }, ready: true }) }));

const files = [{ path: "report.html", name: "report.html", kind: "html", contentType: "text/html", size: 3, sha256: "a".repeat(64), updatedAt: "2026-10-16T10:00:00Z" }];

function session(id: string, options: { count?: number; artifactsUpdatedAt?: string; updatedAt?: string; isTerminated?: boolean } = {}) {
	const updatedAt = options.updatedAt ?? "2026-10-16T10:00:00Z";
	return {
		id, orgId: "org-1", projectId: "p-1", updatedAt, createdAt: updatedAt,
		artifactCount: options.count, artifactsUpdatedAt: options.artifactsUpdatedAt, isTerminated: options.isTerminated ?? false,
	};
}

const noted = vi.hoisted(() => vi.fn());
vi.mock("../lib/cloud-cp/org-sessions-hub", async (importOriginal) => ({ ...(await importOriginal<object>()), noteOrgSessionsRead: noted }));

it("doesn't count a cancelled read as shown, so its change is read again", async () => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const answers: ((page: object) => void)[] = [];
	cloud.listSessions.mockReset().mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
	noted.mockClear();
	const { unmount } = renderHook(() => useCloudSessionsQuery(), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> });
	await waitFor(() => expect(answers).toHaveLength(1));
	await act(() => queryClient.cancelQueries({ queryKey: cloudSessionsQueryKey }));
	await act(async () => answers[0]({ items: [] }));
	expect(noted).not.toHaveBeenCalled();
	const again = act(() => queryClient.refetchQueries({ queryKey: cloudSessionsQueryKey }));
	await waitFor(() => expect(answers).toHaveLength(2));
	answers[1]({ items: [] });
	await again;
	expect(noted).toHaveBeenCalledOnce();
	unmount();
});

describe("useCloudSessionsQuery artifact files", () => {
	let queryClient: QueryClient;
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;

	beforeEach(() => {
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		cloud.listSessions.mockReset();
		cloud.listSessionArtifacts.mockReset().mockResolvedValue({ artifacts: files });
	});

	it("reads the files of a session that has any, archived or not, once per artifact version", async () => {
		cloud.listSessions.mockResolvedValue({ items: [
			session("s-1", { count: 1, artifactsUpdatedAt: "2026-10-16T10:00:00Z" }),
			session("s-2", { count: 0 }),
			session("s-3", { count: 2, isTerminated: true }),
		] });
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.artifactFiles).toEqual(files));
		expect(result.current.data?.[1]?.artifactFiles).toBeUndefined();
		await waitFor(() => expect(result.current.data?.[2]?.artifactFiles).toEqual(files));
		expect(cloud.listSessionArtifacts).toHaveBeenCalledTimes(2);

		// Activity changes updatedAt but not the files: no new read.
		cloud.listSessions.mockResolvedValue({ items: [session("s-1", { count: 1, artifactsUpdatedAt: "2026-10-16T10:00:00Z", updatedAt: "2026-10-16T10:09:00Z" })] });
		await result.current.refetch();
		await waitFor(() => expect(result.current.data?.[0]?.updatedAt).toBe("2026-10-16T10:09:00Z"));
		expect(cloud.listSessionArtifacts).toHaveBeenCalledTimes(2);

		// A commit moves artifactsUpdatedAt: read again.
		cloud.listSessions.mockResolvedValue({ items: [session("s-1", { count: 1, artifactsUpdatedAt: "2026-10-16T10:10:00Z" })] });
		await result.current.refetch();
		await waitFor(() => expect(cloud.listSessionArtifacts).toHaveBeenCalledTimes(3));
	});

	it("reads an already archived session's files on a fresh mount", async () => {
		cloud.listSessions.mockResolvedValue({ items: [session("s-9", { count: 1, isTerminated: true })] });
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.artifactFiles).toEqual(files));
		expect(cloud.listSessionArtifacts).toHaveBeenCalledWith("org-1", "s-9", expect.anything());
	});

	it("keeps the last good list when a new read fails", async () => {
		cloud.listSessions.mockResolvedValue({ items: [session("s-1", { count: 1, artifactsUpdatedAt: "2026-10-16T10:00:00Z" })] });
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.artifactFiles).toEqual(files));

		cloud.listSessionArtifacts.mockRejectedValue(new Error("unavailable"));
		cloud.listSessions.mockResolvedValue({ items: [session("s-1", { count: 1, artifactsUpdatedAt: "2026-10-16T10:10:00Z" })] });
		await result.current.refetch();
		await waitFor(() => expect(cloud.listSessionArtifacts).toHaveBeenCalledTimes(2));
		expect(result.current.data?.[0]?.artifactFiles).toEqual(files);
	});

	it("shows the session list before its file lists arrive", async () => {
		let release: (value: { artifacts: typeof files }) => void = () => {};
		cloud.listSessionArtifacts.mockReturnValue(new Promise((resolve) => { release = resolve; }));
		cloud.listSessions.mockResolvedValue({ items: [session("s-1", { count: 1, artifactsUpdatedAt: "2026-10-16T10:00:00Z" })] });
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(result.current.data).toHaveLength(1));
		expect(result.current.data?.[0]?.artifactFiles).toBeUndefined();
		release({ artifacts: files });
		await waitFor(() => expect(result.current.data?.[0]?.artifactFiles).toEqual(files));
	});

	it("follows a change in how many sessions have files without a hook warning", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		cloud.listSessions.mockResolvedValue({ items: [session("s-1", { count: 1, artifactsUpdatedAt: "2026-10-16T10:00:00Z" })] });
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.artifactFiles).toEqual(files));

		cloud.listSessions.mockResolvedValue({ items: [
			session("s-1", { count: 1, artifactsUpdatedAt: "2026-10-16T10:00:00Z" }),
			session("s-2", { count: 1, artifactsUpdatedAt: "2026-10-16T10:05:00Z" }),
		] });
		await result.current.refetch();
		await waitFor(() => expect(result.current.data?.[1]?.artifactFiles).toEqual(files));
		expect(errors.mock.calls.flat().join(" ")).not.toContain("changed size between renders");
		errors.mockRestore();
	});
});
