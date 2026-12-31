import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { sessionScmSummaryQueryKey } from "../hooks/useSessionScmSummary";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { resetPRTabs, usePRTabs } from "./pr-tabs";
import { usePullRequestLinkOpen } from "./use-pr-link-open";

const navigateToSession = vi.fn();
vi.mock("./navigate-to-session", () => ({ useNavigateToSession: () => navigateToSession }));

const own = "https://github.com/org/repo/pull/7";
const other = "https://github.com/org/repo/pull/8";
const prFact = (url: string) => ({ url, number: Number(url.split("/").pop()), state: "open" });
const session = (id: string, prUrls: string[], extra: Partial<WorkspaceSession> = {}) =>
	({ id, workspaceId: "proj", prs: prUrls.map(prFact), ...extra }) as unknown as WorkspaceSession;

function renderOpen(current: WorkspaceSession, sessions: WorkspaceSession[], summaryUrls: string[] = [], summaryPRs: object[] = [], panelSessions?: WorkspaceSession[]) {
	const client = new QueryClient();
	const key = current.cloud ? ["cloud-session-scm-summary", "cloud", current.cloud.orgId, current.id] : sessionScmSummaryQueryKey(current.id);
	if (summaryUrls.length > 0 || summaryPRs.length > 0) client.setQueryData(key, { prs: [...summaryUrls.map(prFact), ...summaryPRs] });
	client.setQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(undefined), [{ id: "proj", sessions } as unknown as WorkspaceSummary]);
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return renderHook(() => usePullRequestLinkOpen(current, undefined, panelSessions), { wrapper }).result.current;
}

const prTabs = (key: string) => renderHook(() => usePRTabs(key)).result.current;

describe("usePullRequestLinkOpen", () => {
	beforeEach(() => {
		resetPRTabs();
		navigateToSession.mockClear();
		useUiStore.setState({ developerMode: false, inspectorSessions: {} });
	});

	it("opens the chat's own PR in a sidebar tab", () => {
		const current = session("s1", [own]);
		const open = renderOpen(current, [current]);
		expect(open?.(own)).toBe(true);
		expect(prTabs("s1")).toMatchObject({ sidebar: { url: own }, open: [] });
		expect(navigateToSession).not.toHaveBeenCalled();
	});

	it("opens another session's PR in that session's tab and switches to it", () => {
		const current = session("s1", [own]);
		const open = renderOpen(current, [current, session("s2", [other])]);
		expect(open?.(other)).toBe(true);
		expect(prTabs("s2")).toMatchObject({ sidebar: { url: other } });
		expect(navigateToSession).toHaveBeenCalledWith("proj", "s2", undefined);
	});

	it.each(["issuecomment-123", "discussion_r45", "pullrequestreview-6"])("asks the PR's plain tab for the comment a #%s link names", (comment) => {
		const current = session("s1", [own]);
		const open = renderOpen(current, [current]);
		expect(open?.(`${own}#${comment}`)).toBe(true);
		expect(prTabs("s1").sidebar).toMatchObject({ url: own, section: "comments", comment });
		expect(useUiStore.getState().inspectorSessions.s1).toMatchObject({ view: `pr:${own}` });
		expect(open?.(own)).toBe(true);
		expect(prTabs("s1").sidebar).toMatchObject({ url: own, section: "summary", comment: undefined });
	});

	it("opens the summary for a fragment that names no comment", () => {
		const current = session("s1", [own]);
		const open = renderOpen(current, [current]);
		expect(open?.(`${own}#issue-123`)).toBe(true);
		expect(prTabs("s1").sidebar).toMatchObject({ url: own, section: "summary", comment: undefined });
	});

	it("opens a PR the chat's session knows only from its SCM summary", () => {
		const current = session("s1", []);
		const open = renderOpen(current, [current], [other]);
		expect(open?.(other)).toBe(true);
		expect(prTabs("s1")).toMatchObject({ sidebar: { url: other } });
	});

	it("matches a summary PR stored under its API URL by its web URL", () => {
		const current = session("s1", []);
		const api = "https://api.github.com/repos/org/repo/pulls/8";
		const open = renderOpen(current, [current], [], [{ url: api, htmlUrl: other, number: 8, state: "open" }]);
		expect(open?.(other)).toBe(true);
		expect(prTabs("s1")).toMatchObject({ sidebar: { url: api } });
	});

	it("answers false for a PR no session owns", () => {
		const current = session("s1", [own]);
		const open = renderOpen(current, [current]);
		expect(open?.("https://github.com/org/repo/pull/99")).toBe(false);
		expect(prTabs("s1").sidebar).toBeUndefined();
		expect(useUiStore.getState().inspectorSessions).toEqual({});
	});

	it("opens a worker's PR in a bot chat's own sidebar, without leaving the chat", () => {
		const bot = session("bot", []);
		const worker = session("w1", [other]);
		const open = renderOpen(bot, [bot, worker, session("s2", [own])], [], [], [worker]);
		expect(open?.(other)).toBe(true);
		expect(prTabs("bot")).toMatchObject({ sidebar: { url: other } });
		expect(useUiStore.getState().inspectorSessions.bot).toMatchObject({ view: `pr:${other}`, isOpen: true });
		expect(prTabs("w1").sidebar).toBeUndefined();
		expect(navigateToSession).not.toHaveBeenCalled();
		// A PR of a session that is not the bot's still opens in that session.
		expect(open?.(own)).toBe(true);
		expect(navigateToSession).toHaveBeenCalledWith("proj", "s2", undefined);
	});

	it("opens the bot’s worker even when another session lists the same PR first", () => {
		const bot = session("bot", [], { kind: "orchestrator" });
		const worker = session("worker", [other]);
		const open = renderOpen(bot, [session("elsewhere", [other])], [], [], [worker]);
		expect(open?.(other)).toBe(true);
		expect(prTabs("bot").sidebar?.url).toBe(other);
		expect(navigateToSession).not.toHaveBeenCalled();
	});

	it("opens only a Cloud chat's own PR", () => {
		const current = session("s1", [own], { cloud: { orgId: "org" } as WorkspaceSession["cloud"] });
		const summaryOnly = "https://github.com/org/repo/pull/9";
		const sibling = session("s2", [other], { cloud: current.cloud });
		const open = renderOpen(current, [current, sibling, session("local", [other])], [summaryOnly]);
		expect(open?.(own)).toBe(true);
		expect(prTabs("s1")).toMatchObject({ sidebar: { url: own } });
		expect(open?.(summaryOnly)).toBe(true);
		expect(prTabs("s1").sidebar?.url).toBe(summaryOnly);
		expect(open?.(other)).toBe(false);
		expect(navigateToSession).not.toHaveBeenCalled();
	});
});
