import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPreviousAccountState } from "./useCloudAccountSwitchReset";
import { OLDER_CLOUD_SESSIONS_REFRESH_MS, useCloudSessionsQuery } from "./useWorkspaceQuery";

const cloud = vi.hoisted(() => ({ listSessions: vi.fn(), listSessionArtifacts: vi.fn() }));
const account = vi.hoisted(() => ({ id: "user-a" }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: cloud, ready: true, baseUrl: "https://cp.test", userId: account.id }) }));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" }, ready: true }) }));

const files = [{ path: "report.html", name: "report.html", kind: "html", contentType: "text/html", size: 3, sha256: "a".repeat(64), updatedAt: "2026-10-16T10:00:00Z" }];

function session(id: string, options: { count?: number; artifactsUpdatedAt?: string; updatedAt?: string; isTerminated?: boolean } = {}) {
	const updatedAt = options.updatedAt ?? "2026-10-16T10:00:00Z";
	return {
		id, orgId: "org-1", projectId: "p-1", updatedAt, createdAt: updatedAt,
		artifactCount: options.count, artifactsUpdatedAt: options.artifactsUpdatedAt, isTerminated: options.isTerminated ?? false,
	};
}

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

describe("useCloudSessionsQuery past the first page", () => {
	type Row = ReturnType<typeof session> & { prs?: unknown[] };
	let queryClient: QueryClient;
	let rows: Row[];
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	const minutesAgo = (minutes: number) => new Date(Date.UTC(2026, 9, 16, 12) - minutes * 60_000).toISOString();
	const older = () => cloud.listSessions.mock.calls.filter(([, query]) => query.archived === "exclude");
	const ids = (data: { id: string }[] | undefined) => data?.map((row) => row.id) ?? [];

	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		account.id = "user-a";
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// Newest first, one a minute; the last 130 are idle for longer than the first page.
		rows = Array.from({ length: 230 }, (_, index) => session(`s-${index}`, { updatedAt: minutesAgo(index), isTerminated: index % 10 === 5 }));
		cloud.listSessionArtifacts.mockReset().mockResolvedValue({ artifacts: files });
		cloud.listSessions.mockReset().mockImplementation(async (_org: string, query: { limit: number; cursor?: string; archived?: string }) => {
			const kept = rows.filter((row) => !query.archived || !row.isTerminated).toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
			const from = Number(query.cursor ?? 0);
			const end = from + query.limit;
			return { items: kept.slice(from, end), page: { hasMore: end < kept.length, ...(end < kept.length ? { nextCursor: String(end) } : {}) } };
		});
	});
	afterEach(() => vi.useRealTimers());

	it("lists live sessions past it once each, however many surfaces read the list, without reading their files", async () => {
		rows[229] = { ...rows[229]!, artifactCount: 3 };
		const { result } = renderHook(() => [useCloudSessionsQuery(), useCloudSessionsQuery(), useCloudSessionsQuery()] as const, { wrapper });
		await waitFor(() => expect(ids(result.current[2].data)).toContain("s-229"));
		const listed = ids(result.current[0].data);
		expect(new Set(listed).size).toBe(listed.length);
		// Every live session, and the archived ones only as far as the page reaches.
		expect(listed).toHaveLength(207 + 10);
		expect(cloud.listSessionArtifacts).not.toHaveBeenCalled();
		expect(older()).toHaveLength(3);

		await act(async () => { await queryClient.invalidateQueries({ queryKey: ["cloud-sessions"] }); });
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(older()).toHaveLength(3);
		await act(() => vi.advanceTimersByTimeAsync(OLDER_CLOUD_SESSIONS_REFRESH_MS));
		expect(older()).toHaveLength(6);
	});

	it("keeps a session that other activity pushes off the page, and drops one that is gone or archived", async () => {
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(ids(result.current.data)).toContain("s-229"));
		const reads = older().length;
		rows[99] = { ...rows[99]!, displayName: "Seen last on the page" } as Row;
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		// s-150 wakes and takes the last place; s-3 is no longer readable.
		rows[150] = { ...rows[150]!, updatedAt: minutesAgo(-1) };
		rows[151] = { ...rows[151]!, updatedAt: minutesAgo(-2) };
		rows = rows.filter((row) => row.id !== "s-3");
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		await waitFor(() => expect(ids(result.current.data).indexOf("s-150")).toBe(1));
		expect(ids(result.current.data).filter((id) => id === "s-150")).toHaveLength(1);
		expect(ids(result.current.data)).not.toContain("s-3");
		expect(result.current.data?.find((row) => row.id === "s-99")).toMatchObject({ displayName: "Seen last on the page" });
		expect(older()).toHaveLength(reads);
	});

	it("never loses or repeats a session that becomes active while the older pages are read", async () => {
		const read = cloud.listSessions.getMockImplementation()!;
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(ids(result.current.data)).toContain("s-229"));
		// Between two pages of the next refresh, s-210 leaves the part not read yet for the top,
		// and s-120 was already active before it but after the last poll.
		let moved = false;
		cloud.listSessions.mockImplementation(async (org, query, options) => {
			if (query.archived && !query.cursor && !moved) {
				rows[120] = { ...rows[120]!, updatedAt: minutesAgo(-1) };
				const first = await read(org, query, options);
				rows[210] = { ...rows[210]!, updatedAt: minutesAgo(-2) };
				moved = true;
				return first;
			}
			return read(org, query, options);
		});
		const seen: string[][] = [];
		const watch = queryClient.getQueryCache().subscribe(() => seen.push(ids(result.current.data)));
		await act(() => vi.advanceTimersByTimeAsync(OLDER_CLOUD_SESSIONS_REFRESH_MS));
		expect(moved).toBe(true);
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		watch();
		expect(seen.every((shown) => shown.includes("s-120") && new Set(shown).size === shown.length)).toBe(true);
		expect(ids(result.current.data).slice(0, 2)).toEqual(["s-210", "s-120"]);
	});

	it("keeps a session whose time ties the page's last one, which only its id puts past it", async () => {
		rows[100] = { ...rows[100]!, updatedAt: rows[99]!.updatedAt };
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(ids(result.current.data)).toContain("s-229"));
		expect(ids(result.current.data)).toContain("s-100");
		expect(new Set(ids(result.current.data)).size).toBe(result.current.data?.length);
	});

	it("reads files only for the polled page when every session has artifacts, and then for one that wakes", async () => {
		rows = rows.map((row) => ({ ...row, artifactCount: 2, artifactsUpdatedAt: row.updatedAt }));
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(ids(result.current.data)).toContain("s-229"));
		await waitFor(() => expect(cloud.listSessionArtifacts).toHaveBeenCalledTimes(100));
		await act(() => vi.advanceTimersByTimeAsync(OLDER_CLOUD_SESSIONS_REFRESH_MS + 5_000));
		expect(cloud.listSessionArtifacts).toHaveBeenCalledTimes(100);
		rows[229] = { ...rows[229]!, updatedAt: minutesAgo(-1) };
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		await waitFor(() => expect(cloud.listSessionArtifacts).toHaveBeenCalledTimes(101));
		// The one it pushed off the page keeps the files already read for it.
		expect(result.current.data?.find((row) => row.id === "s-99")?.artifactFiles).toEqual(files);
	});

	it("keeps the page when the older ones cannot be read, and asks again a minute later", async () => {
		const read = cloud.listSessions.getMockImplementation()!;
		cloud.listSessions.mockImplementation(async (org, query, options) => {
			if (query.archived) throw new Error("offline");
			return read(org, query, options);
		});
		const { result } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(older().length).toBeGreaterThan(0));
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(result.current.isError).toBe(false);
		expect(result.current.data).toHaveLength(100);
		const failed = older().length;
		expect(failed).toBeLessThanOrEqual(2);
		cloud.listSessions.mockImplementation(read);
		await act(() => vi.advanceTimersByTimeAsync(61_000));
		await waitFor(() => expect(ids(result.current.data)).toContain("s-229"));
	});

	it("never shows one account's older sessions, or a late answer to it, to the next", async () => {
		const read = cloud.listSessions.getMockImplementation()!;
		const { result, rerender } = renderHook(() => useCloudSessionsQuery(), { wrapper });
		await waitFor(() => expect(ids(result.current.data)).toContain("s-229"));
		let answerLate: () => void = () => {};
		cloud.listSessions.mockImplementation((org, query, options) => new Promise((resolve) => { answerLate = () => resolve(read(org, query, options)); }));
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		cloud.listSessions.mockResolvedValue({ items: [session("theirs")], page: { hasMore: false } });
		account.id = "user-b";
		act(() => {
			rerender();
			clearPreviousAccountState(queryClient);
		});
		await act(async () => { answerLate(); });
		await waitFor(() => expect(ids(result.current.data)).toEqual(["theirs"]));
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		expect(ids(result.current.data)).toEqual(["theirs"]);
	});
});
