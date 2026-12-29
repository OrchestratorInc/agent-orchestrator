import { QueryClientProvider } from "@tanstack/react-query";
import type { WorkspaceSession } from "../../types/workspace";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { linkPreviewQueryKey } from "../../hooks/useLinkPreview";
import { ChatPROwners, useChatPROwners, preloadPullRequestPreview, pullRequestPreviewQueryKey, type PullRequestPreview } from "../../hooks/usePullRequestPreview";
import { remoteProjectsQueryKey, remoteSessionsQueryKey } from "../../hooks/useWorkspaceQuery";
import { queryClient } from "../../lib/query-client";
import { ChatMarkdown } from "./ChatMarkdown";
import { pullRequestChipLabel } from "./PullRequestLink";

const { getMock, connected } = vi.hoisted(() => ({ getMock: vi.fn(), connected: { hosts: [] as string[] } }));
vi.mock("../../hooks/useHostConnection", async (importOriginal) => ({
	...await importOriginal<typeof import("../../hooks/useHostConnection")>(),
	useConnectedHosts: () => connected.hosts,
}));
vi.mock("../../lib/api-client", async (importOriginal) => ({
	...await importOriginal<typeof import("../../lib/api-client")>(),
	apiClient: { GET: getMock },
}));

const cloud = vi.hoisted(() => ({ listSessions: vi.fn(), ready: false, org: { id: "org" }, user: "user-a", navigate: vi.fn() }));
vi.mock("../../hooks/useCloudCp", async (importOriginal) => ({
	...await importOriginal<typeof import("../../hooks/useCloudCp")>(),
	useCloudCp: () => ({ client: cloud, ready: cloud.ready, loading: false, baseUrl: "https://cp.test", userId: cloud.user }),
}));
vi.mock("../../hooks/useCloudOrg", async (importOriginal) => ({
	...await importOriginal<typeof import("../../hooks/useCloudOrg")>(),
	useCloudOrg: () => ({ org: cloud.ready ? cloud.org : undefined, ready: cloud.ready, isLoading: false }),
}));
vi.mock("../../lib/navigate-to-session", async (importOriginal) => ({
	...await importOriginal<typeof import("../../lib/navigate-to-session")>(),
	useNavigateToSession: () => cloud.navigate,
}));

const PR = "https://github.com/acme/api/pull/12";

afterEach(() => {
	queryClient.clear();
	getMock.mockReset();
	connected.hosts = [];
	Object.assign(cloud, { ready: false, user: "user-a" });
	cloud.listSessions.mockReset();
	cloud.navigate.mockReset();
});

function seed(url: string, preview: Partial<PullRequestPreview>) {
	queryClient.setQueryData(pullRequestPreviewQueryKey(url), {
		url, repo: "acme/api", number: 12, title: "Fix the share menu", state: "open",
		additions: 0, deletions: 0, changedFiles: 0, ...preview,
	} satisfies PullRequestPreview);
}

const updatedAt = "2026-06-15T00:00:00Z";
const fact = { url: PR, number: 12, state: "open", ci: "pending", review: "none", mergeability: "unknown", reviewComments: false, updatedAt } as const;
const worker: WorkspaceSession = {
	id: "worker", workspaceId: "project", workspaceName: "api", title: "Agent task",
	provider: "codex", status: "working", updatedAt, prs: [fact],
};
const summary = {
	...fact, title: "Share menu", repo: "acme/api", headSha: "abc", sourceBranch: "fix/share", targetBranch: "main",
	ci: { state: "passing" }, additions: 20, deletions: 1, changedFiles: 3,
};

function Chat({ sessions, text = PR, current = { ...worker, prs: [] } }: { sessions: WorkspaceSession[]; text?: string; current?: WorkspaceSession }) {
	const owners = useChatPROwners({ ...current, id: "orchestrator", kind: "orchestrator" }, sessions);
	return <ChatPROwners.Provider value={owners}><ChatMarkdown text={text} /></ChatPROwners.Provider>;
}

function Wrapper({ children }: { children: React.ReactNode }) {
	return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

describe("pullRequestChipLabel", () => {
	it("makes a chip only of text that names the same PR", () => {
		expect(pullRequestChipLabel(PR, PR)).toEqual({ number: 12 });
		expect(pullRequestChipLabel(PR, `${PR}/`)).toEqual({ number: 12 });
		expect(pullRequestChipLabel(PR, "#12")).toEqual({ number: 12 });
		expect(pullRequestChipLabel(PR, "PR #12")).toEqual({ number: 12 });
		expect(pullRequestChipLabel(PR, "acme/api#12")).toEqual({ repo: "acme/api", number: 12 });
		expect(pullRequestChipLabel(PR, "#13")).toBeUndefined();
		expect(pullRequestChipLabel(PR, "other/api#12")).toBeUndefined();
		expect(pullRequestChipLabel(PR, "the share fix")).toBeUndefined();
		expect(pullRequestChipLabel(`${PR}/files`, "#12")).toBeUndefined();
		expect(pullRequestChipLabel("https://github.com/acme/api/issues/12", "#12")).toBeUndefined();
	});

	it("keeps a PR number's leading zeroes out of the chip and makes none of an invalid number", () => {
		const url = (id: string) => `https://github.com/acme/api/pull/${id}`;
		expect(pullRequestChipLabel(url("0012"), url("0012"))).toEqual({ number: 12 });
		expect(pullRequestChipLabel(url("0"), url("0"))).toBeUndefined();
		expect(pullRequestChipLabel(url("0"), "#0")).toBeUndefined();
		expect(pullRequestChipLabel(url("9007199254740993"), url("9007199254740993"))).toBeUndefined();
	});
});

describe("pull request links in chat", () => {
	const text = `Reviewed ${PR}, which builds on [acme/api#9](https://github.com/acme/api/pull/9), and [the share fix](https://github.com/acme/api/pull/14).`;

	it.each([false, true])("draws PR references as chips and keeps worded links as text (streaming: %s)", (streaming) => {
		render(<ChatMarkdown streaming={streaming} text={text} />);
		const bare = screen.getByRole("link", { name: "#12" });
		expect(bare).toHaveAttribute("href", PR);
		expect(bare.className).toContain("bg-interactive-active");
		expect(bare.querySelector("[data-link-favicon]")).toBeNull();
		// Until its state is known, a chip carries GitHub's mark in the text colour.
		expect(bare.querySelector("svg")?.getAttribute("class")).toContain("text-foreground");

		const cross = screen.getByRole("link", { name: /^acme\/api\s?#9$/ });
		expect(within(cross).getByText("acme/api")).toHaveClass("text-muted-foreground");

		const worded = screen.getByRole("link", { name: "the share fix" });
		expect(worded.className).toContain("text-markdown-link");
		expect(worded.querySelector("[data-link-favicon]")).not.toBeNull();
	});

	it("colours a chip by its PR's state once read", () => {
		seed(PR, { state: "merged" });
		render(<ChatMarkdown text={`See ${PR}`} />);
		const chip = screen.getByRole("link", { name: "#12, merged" });
		expect(chip.querySelector("svg")?.getAttribute("class")).toContain("text-status-merged");
	});

	it("marks a chip, so a bubble can colour it for its own fill", () => {
		render(<ChatMarkdown text={`See ${PR}`} />);
		expect(screen.getByRole("link", { name: "#12" })).toHaveAttribute("data-pr-chip");
	});

	it("keeps a draft's icon in the muted text colour", () => {
		seed(PR, { state: "draft" });
		render(<ChatMarkdown text={`See ${PR}`} />);
		const chip = screen.getByRole("link", { name: "#12, draft" });
		expect(chip.querySelector("svg")?.getAttribute("class")).toContain("text-muted-foreground");
	});

	it("shows the PR's card on hover", async () => {
		seed(PR, {
			state: "merged", checks: "passing", sourceBranch: "fix/share", targetBranch: "main",
			additions: 42, deletions: 8, changedFiles: 3, stateChangedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
		});
		render(<ChatMarkdown text={`See ${PR}`} />);
		await userEvent.setup().hover(screen.getByRole("link", { name: "#12, merged" }));
		const card = await screen.findByTestId("pr-preview-card", undefined, { timeout: 3_000 });
		expect(within(card).getByText("acme/api")).toBeInTheDocument();
		expect(within(card).getByText("Fix the share menu")).toBeInTheDocument();
		expect(within(card).getByText("Merged")).toBeInTheDocument();
		expect(within(card).getByText("2 days ago")).toBeInTheDocument();
		expect(within(card).getByText("fix/share → main")).toBeInTheDocument();
		expect(within(card).getByText("Checks passing")).toBeInTheDocument();
		expect(within(card).getByText("+42")).toBeInTheDocument();
		expect(within(card).getByText(/3 files/)).toBeInTheDocument();
	});

	it("reads the owning Cloud session on first hover and follows its sidebar through close, reopen and merge", async () => {
		const cloud = { ...worker, cloud: { orgId: "org" } };
		const other = "https://github.com/acme/other/pull/12";
		const key = ["cloud-session-scm-summary", "cloud", "org", "worker"];
		queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "cloud" });
		queryClient.setQueryData(key, { prs: [summary] });
		seed(PR, { state: "draft" });
		seed(other, { repo: "acme/other" });
		render(<Chat current={cloud} sessions={[cloud]} text={`See ${PR} and [acme/other#12](${other})`} />, { wrapper: Wrapper });
		await userEvent.setup().hover(screen.getByRole("link", { name: "#12, open" }));
		const card = await screen.findByTestId("pr-preview-card", undefined, { timeout: 3_000 });
		expect(card).toHaveTextContent("Share menu");
		expect(card).toHaveTextContent("Checks passing");
		for (const state of ["closed", "open", "merged"]) {
			act(() => {
				queryClient.setQueryData(key, { prs: [{ ...summary, state, ci: { state: "failing" } }] });
			});
			expect(await within(card).findByText(new RegExp(`^${state}$`, "i"))).toBeInTheDocument();
			expect(card).toHaveTextContent("Checks failing");
			expect(screen.getByRole("link", { name: `#12, ${state}` })).toBeInTheDocument();
		}
		expect(screen.getByRole("link", { name: /other#12, open/ })).toBeInTheDocument();
		expect(getMock).not.toHaveBeenCalled();
	});

	it("shows the tracked state immediately and shares one local detail read across aliases and repeat hovers", async () => {
		const merged = { ...worker, prs: [{ ...fact, state: "merged" as const }] };
		const pending = Promise.withResolvers<{ data: { prs: typeof summary[] } }>();
		getMock.mockReturnValue(pending.promise);
		render(<Chat sessions={[merged]} text={`${PR} and [checkout](https://github.com:443/Acme/API/pull/0012#discussion)`} />, { wrapper: Wrapper });
		const user = userEvent.setup();
		const link = screen.getByRole("link", { name: "checkout" });
		expect(getMock).not.toHaveBeenCalled();
		await user.hover(link);
		const card = await screen.findByTestId("pr-preview-card", undefined, { timeout: 3_000 });
		expect(card).toHaveTextContent("Merged");
		expect(within(card).queryByRole("link", { name: "Agent task" })).toBeNull();
		expect(within(card).getByRole("button", { name: "Open Agent task" })).toBeInTheDocument();
		pending.resolve({ data: { prs: [summary] } });
		expect(await within(card).findByText("Share menu")).toBeInTheDocument();
		expect(card).toHaveTextContent("Merged");
		await user.unhover(link);
		await user.hover(screen.getByRole("link", { name: "#12, merged" }));
		expect(await screen.findByTestId("pr-preview-card")).toHaveTextContent("Merged");
		expect(getMock.mock.calls.filter(([path]) => path !== "/api/v1/settings")).toEqual([["/api/v1/sessions/{sessionId}/pr", { params: { path: { sessionId: "worker" } } }]]);
	});

	it("keeps a merge confirmed in the sidebar while a session read is in flight", async () => {
		const key = ["session-scm-summary", "local", "worker"];
		queryClient.setQueryData(key, { prs: [summary] }, { updatedAt: 1 });
		const pending = Promise.withResolvers<{ data: { prs: typeof summary[] } }>();
		getMock.mockReturnValue(pending.promise);
		render(<Chat sessions={[worker]} />, { wrapper: Wrapper });
		await userEvent.setup().hover(screen.getByRole("link", { name: "#12, open" }));
		const card = await screen.findByTestId("pr-preview-card", undefined, { timeout: 3_000 });
		expect(queryClient.isFetching({ queryKey: key })).toBe(1);
		act(() => { queryClient.setQueryData(key, { prs: [{ ...summary, state: "merged" }] }); });
		expect(await within(card).findByText("Merged")).toBeInTheDocument();
		pending.resolve({ data: { prs: [summary] } });
		await waitFor(() => expect(queryClient.isFetching({ queryKey: key })).toBe(0));
		expect(queryClient.getQueryData(key)).toMatchObject({ prs: [{ state: "merged" }] });
		expect(card).toHaveTextContent("Merged");
	});

	it.each(["incomplete", "failed"])("fills card details on hover after a %s session read, without taking fallback status", async (read) => {
		const key = ["session-scm-summary", "local", "worker"];
		if (read === "incomplete") queryClient.setQueryData(key, { prs: [{ ...summary, state: "merged", headSha: "", title: "", sourceBranch: "", targetBranch: "" }] });
		getMock.mockImplementation(async (path: string) => path === "/api/v1/pr-preview"
			? { data: { ...summary, state: "open", checks: "failing" } }
			: { error: { message: "Session unavailable" } });
		render(<Chat sessions={[{ ...worker, prs: [{ ...fact, state: "merged", ci: "passing" }] }]} />, { wrapper: Wrapper });
		expect(getMock).not.toHaveBeenCalled();
		await userEvent.setup().hover(screen.getByRole("link", { name: "#12, merged" }));
		const card = await screen.findByTestId("pr-preview-card", undefined, { timeout: 3_000 });
		expect(await within(card).findByText("Share menu", undefined, { timeout: 3_000 })).toBeInTheDocument();
		expect(card).toHaveTextContent("Merged");
		expect(card).toHaveTextContent("fix/share → main");
		expect(card).toHaveTextContent("Checks passing");
		expect(getMock.mock.calls.filter(([path]) => path === "/api/v1/pr-preview")).toHaveLength(1);
	});

	it.each([true, false])("keeps a merge after a worker leaves without carrying details or crossing organizations (cached: %s)", async (cached) => {
		if (cached) seed(PR, { state: "open", title: "Standalone" });
		const pending = Promise.withResolvers<{ data: typeof summary }>();
		getMock.mockReturnValue(pending.promise);
		queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "cloud" });
		queryClient.setQueryData(["cloud-session-scm-summary", "cloud", "org", "worker"], { prs: [{ ...summary, state: "merged" }] });
		const current = { ...worker, cloud: { orgId: "org" }, prs: [] };
		const { rerender } = render(<Chat current={current} sessions={[{ ...worker, cloud: current.cloud }]} />, { wrapper: Wrapper });
		await userEvent.setup().hover(screen.getByRole("link", { name: "#12, merged" }));
		const card = await screen.findByTestId("pr-preview-card", undefined, { timeout: 3_000 });
		rerender(<Chat current={current} sessions={[]} />);
		expect(screen.getByRole("link", { name: "#12, merged" })).toBeInTheDocument();
		expect(card).toHaveTextContent("Merged");
		expect(card).not.toHaveTextContent("Share menu");
		pending.resolve({ data: { ...summary, title: "Standalone" } });
		expect(await within(card).findByText("Standalone")).toBeInTheDocument();
		expect(card).toHaveTextContent("Merged");
		expect(screen.getByRole("link", { name: "#12, merged" })).toBeInTheDocument();
		rerender(<Chat current={{ ...current, cloud: { orgId: "other" } }} sessions={[]} />);
		expect(screen.getByRole("link", { name: "#12, open" })).toBeInTheDocument();
	});

	it("ignores another host, organization and mismatched PR number", () => {
		seed(PR, { state: "closed" });
		render(<Chat sessions={[{ ...worker, hostId: "host" }, { ...worker, cloud: { orgId: "other" } }, { ...worker, prs: [{ ...fact, number: 13 }] }]} />, { wrapper: Wrapper });
		expect(screen.getByRole("link", { name: "#12, closed" })).toBeInTheDocument();
	});

	it("lists the sessions on the PR from other projects, machines and Cloud, once each", async () => {
		seed(PR, {});
		queryClient.setQueryData(["workspaces"], [
			{ id: "project", name: "api", path: "/api", sessions: [worker, { ...worker, id: "archived", title: "Archived task", isTerminated: true, status: "terminated" }] },
			{ id: "elsewhere", name: "web", path: "/web", sessions: [
				{ ...worker, id: "cloud-worker", workspaceId: "elsewhere", title: "Cloud task", cloud: { orgId: "org" } },
				{ ...worker, id: "unrelated", title: "Unrelated task", prs: [{ ...fact, url: "https://github.com/acme/api/pull/13", number: 13 }] },
			] },
		]);
		connected.hosts = ["studio"];
		queryClient.setQueryData(remoteProjectsQueryKey("studio"), [{ id: "remote-project", name: "api", path: "/api" }]);
		queryClient.setQueryData(remoteSessionsQueryKey("studio"), [{ id: "worker", projectId: "remote-project", displayName: "Studio task", harness: "codex", status: "working", updatedAt, prs: [fact] }]);
		getMock.mockResolvedValue({ data: { prs: [summary] } });
		render(<Chat sessions={[worker]} />, { wrapper: Wrapper });
		await userEvent.setup().hover(screen.getByRole("link", { name: "#12, open" }));
		const card = await screen.findByTestId("pr-preview-card", undefined, { timeout: 3_000 });
		const rows = within(card).getAllByRole("button").map((row) => row.getAttribute("aria-label"));
		expect(rows).toEqual([expect.stringContaining("Agent task"), expect.stringContaining("Cloud task"), expect.stringContaining("Studio task")]);
	});

	describe("Cloud sessions no list has loaded", () => {
		const cloudRow = (id: string, over: object = {}) => ({
			id, orgId: "org", projectId: "cloud-project", displayName: id, kind: "worker", harness: "codex", status: "idle",
			isTerminated: false, createdAt: updatedAt, updatedAt, prs: [fact], ...over,
		});
		const open = async () => {
			seed(PR, {});
			const view = render(<Chat sessions={[]} />, { wrapper: Wrapper });
			await userEvent.setup().hover(screen.getByRole("link", { name: "#12, open" }));
			return { ...view, card: await screen.findByTestId("pr-preview-card", undefined, { timeout: 3_000 }) };
		};

		it("lists every live claimant by the pull request itself, and opens the one chosen from the keyboard", async () => {
			cloud.ready = true;
			cloud.listSessions.mockResolvedValue({ items: [
				cloudRow("Idle owner"),
				cloudRow("Second claimant", { projectId: "unlisted" }),
				cloudRow("Orchestrator", { kind: "orchestrator" }),
			] });
			queryClient.setQueryData(["workspaces"], [{ id: "cloud-project", name: "api", path: "", kind: "cloud", cloudOrgId: "org", sessions: [] }]);
			const { card } = await open();
			const rows = await within(card).findAllByRole("button");
			expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([expect.stringContaining("Idle owner"), expect.stringContaining("Second claimant")]);
			expect(cloud.listSessions).toHaveBeenCalledExactlyOnceWith("org", { pullRequest: PR, archived: "exclude", limit: 100 }, expect.anything());
			act(() => rows[1]!.focus());
			await userEvent.setup().keyboard("{Enter}");
			expect(cloud.navigate).toHaveBeenCalledWith("unlisted", "Second claimant", undefined);
		});

		it("asks while the pointer rests on the link, so the card opens on its rows", async () => {
			cloud.ready = true;
			cloud.listSessions.mockResolvedValue({ items: [cloudRow("Idle owner")] });
			seed(PR, {});
			render(<Chat sessions={[]} />, { wrapper: Wrapper });
			fireEvent.pointerEnter(screen.getByRole("link", { name: "#12, open" }), { pointerType: "mouse" });
			await waitFor(() => expect(cloud.listSessions).toHaveBeenCalledTimes(1));
			expect(screen.queryByTestId("pr-preview-card")).toBeNull();
			const card = await screen.findByTestId("pr-preview-card", undefined, { timeout: 3_000 });
			expect(within(card).getByRole("button", { name: /Idle owner/ })).toBeInTheDocument();
			expect(cloud.listSessions).toHaveBeenCalledTimes(1);
		});

		it("takes nothing but the pull request's sessions from a control plane that ignores the filter", async () => {
			cloud.ready = true;
			cloud.listSessions.mockResolvedValue({ items: [
				cloudRow("Other work", { prs: [] }),
				cloudRow("Other number", { prs: [{ ...fact, url: "https://github.com/acme/api/pull/120", number: 120 }] }),
				cloudRow("Other repository", { prs: [{ ...fact, url: "https://github.com/acme/api-two/pull/12" }] }),
				cloudRow("Owner", { prs: [{ ...fact, url: "https://github.com/Acme/API/pull/12" }] }),
			] });
			const { card } = await open();
			expect((await within(card).findAllByRole("button")).map((row) => row.getAttribute("aria-label"))).toEqual([expect.stringContaining("Owner")]);
		});

		it("says when they could not be checked, and finds them on Retry", async () => {
			cloud.ready = true;
			cloud.listSessions.mockRejectedValue(new Error("offline"));
			queryClient.setQueryData(["workspaces"], [{ id: "project", name: "api", path: "/api", sessions: [worker] }]);
			const { card } = await open();
			expect(await within(card).findByText("Some Cloud sessions couldn't be checked.", undefined, { timeout: 3_000 })).toBeInTheDocument();
			expect(within(card).getByRole("button", { name: /Agent task/ })).toBeInTheDocument();
			cloud.listSessions.mockResolvedValue({ items: [cloudRow("Idle owner")] });
			await userEvent.setup().click(within(card).getByRole("button", { name: "Retry" }));
			expect(await within(card).findByRole("button", { name: /Idle owner/ })).toBeInTheDocument();
			expect(within(card).queryByText("Some Cloud sessions couldn't be checked.")).toBeNull();
		});

		it("asks once and says nothing when the organization refuses, and drops them for another account", async () => {
			cloud.ready = true;
			cloud.listSessions.mockResolvedValue({ items: [cloudRow("Idle owner")] });
			const { card, rerender } = await open();
			await within(card).findByRole("button", { name: /Idle owner/ });
			const { CloudCpError } = await import("../../lib/cloud-cp/errors");
			cloud.listSessions.mockReset().mockRejectedValue(new CloudCpError("You do not have access to this organization.", { status: 403, code: "forbidden" }));
			cloud.user = "user-b";
			rerender(<Chat sessions={[]} current={{ ...worker, prs: [] }} />);
			await waitFor(() => expect(cloud.listSessions).toHaveBeenCalledTimes(1));
			await waitFor(() => expect(within(card).queryAllByRole("button")).toEqual([]));
			expect(card).not.toHaveTextContent("couldn't be checked");
		});
	});

	it("ignores a late standalone preload once the workspace supplies a merge", async () => {
		const pending = Promise.withResolvers<{ data: typeof summary }>();
		getMock.mockReturnValue(pending.promise);
		const preload = preloadPullRequestPreview(PR);
		const { rerender } = render(<Chat sessions={[]} />, { wrapper: Wrapper });
		rerender(<Chat sessions={[{ ...worker, prs: [{ ...fact, state: "merged" }] }]} />);
		pending.resolve({ data: summary });
		await act(async () => { await preload; });
		expect(screen.getByRole("link", { name: "#12, merged" })).toBeInTheDocument();
		expect(getMock).toHaveBeenCalledTimes(1);
	});

	it("shows the page's own preview when the daemon cannot read the PR", async () => {
		// No GitHub provider: the daemon answers 501.
		getMock.mockResolvedValue({ data: undefined, error: { error: { code: "NOT_IMPLEMENTED", message: "Not implemented" } } });
		queryClient.setQueryData(linkPreviewQueryKey(PR), { url: PR, title: "Fix the share menu by mira" });
		render(<ChatMarkdown text={`See ${PR}`} />);
		await userEvent.setup().hover(screen.getByRole("link", { name: "#12" }));
		expect(await screen.findByTestId("link-preview-card", undefined, { timeout: 3_000 })).toHaveTextContent("Fix the share menu by mira");
		expect(screen.queryByTestId("pr-preview-card")).not.toBeInTheDocument();
		expect(getMock).toHaveBeenCalledWith("/api/v1/pr-preview", expect.objectContaining({ params: { query: { url: PR } } }));
	});
});
