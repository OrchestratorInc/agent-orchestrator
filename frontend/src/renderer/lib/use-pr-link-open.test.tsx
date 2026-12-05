import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { sessionScmSummaryQueryKey } from "../hooks/useSessionScmSummary";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { resetPRTabs } from "./pr-tabs";
import { usePullRequestLinkOpen } from "./use-pr-link-open";

const navigateToSession = vi.fn();
vi.mock("./navigate-to-session", () => ({ useNavigateToSession: () => navigateToSession }));

const own = "https://github.com/org/repo/pull/7";
const other = "https://github.com/org/repo/pull/8";
const prFact = (url: string) => ({ url, number: Number(url.split("/").pop()), state: "open" });
const session = (id: string, prUrls: string[], extra: Partial<WorkspaceSession> = {}) =>
	({ id, workspaceId: "proj", prs: prUrls.map(prFact), ...extra }) as unknown as WorkspaceSession;

function renderOpen(current: WorkspaceSession, sessions: WorkspaceSession[], summaryUrls: string[] = [], summaryPRs: object[] = []) {
	const client = new QueryClient();
	if (summaryUrls.length > 0 || summaryPRs.length > 0) client.setQueryData(sessionScmSummaryQueryKey(current.id, undefined), { prs: [...summaryUrls.map(prFact), ...summaryPRs] });
	client.setQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(undefined), [{ id: "proj", sessions } as unknown as WorkspaceSummary]);
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return renderHook(() => usePullRequestLinkOpen(current), { wrapper }).result.current;
}

describe("usePullRequestLinkOpen", () => {
	beforeEach(() => {
		resetPRTabs();
		navigateToSession.mockClear();
		useUiStore.setState({ developerMode: false, modularSidebar: false, prView: false, inspectorSessions: {} });
	});

	it("opens the chat's own PR in its right-sidebar PR tab", () => {
		const current = session("s1", [own]);
		const open = renderOpen(current, [current]);
		expect(open?.(own)).toBe(true);
		expect(useUiStore.getState().inspectorSessions.s1).toMatchObject({ isOpen: true, view: `pr:${own}` });
		expect(navigateToSession).not.toHaveBeenCalled();
	});

	it("opens another session's PR in that session's PR tab and switches to it", () => {
		const current = session("s1", [own]);
		const open = renderOpen(current, [current, session("s2", [other])]);
		expect(open?.(other)).toBe(true);
		expect(useUiStore.getState().inspectorSessions.s2).toMatchObject({ isOpen: true, view: `pr:${other}` });
		expect(navigateToSession).toHaveBeenCalledWith("proj", "s2", undefined);
	});

	it("opens the session's spelling of a PR linked with a fragment", () => {
		const current = session("s1", [own]);
		const open = renderOpen(current, [current]);
		expect(open?.(`${own}#issuecomment-123`)).toBe(true);
		expect(useUiStore.getState().inspectorSessions.s1).toMatchObject({ view: `pr:${own}` });
	});

	it("opens a PR the chat's session knows only from its SCM summary", () => {
		const current = session("s1", []);
		const open = renderOpen(current, [current], [other]);
		expect(open?.(other)).toBe(true);
		expect(useUiStore.getState().inspectorSessions.s1).toMatchObject({ view: `pr:${other}` });
	});

	it("matches a summary PR stored under its API URL by its web URL", () => {
		const current = session("s1", []);
		const api = "https://api.github.com/repos/org/repo/pulls/8";
		const open = renderOpen(current, [current], [], [{ url: api, htmlUrl: other, number: 8, state: "open" }]);
		expect(open?.(other)).toBe(true);
		expect(useUiStore.getState().inspectorSessions.s1).toMatchObject({ view: `pr:${api}` });
	});

	it("answers false for a PR no session owns", () => {
		const current = session("s1", [own]);
		const open = renderOpen(current, [current]);
		expect(open?.("https://github.com/org/repo/pull/99")).toBe(false);
		expect(useUiStore.getState().inspectorSessions).toEqual({});
	});

	it("offers nothing for a Cloud chat", () => {
		const current = session("s1", [own], { cloud: { orgId: "org" } as WorkspaceSession["cloud"] });
		expect(renderOpen(current, [current])).toBeUndefined();
	});
});
