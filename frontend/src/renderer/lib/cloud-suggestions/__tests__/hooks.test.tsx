import { QueryClient } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { workspaceQueryKey } from "../../../hooks/useWorkspaceQuery";
import { useUiStore } from "../../../stores/ui-store";
import type { WorkspaceSession, WorkspaceSummary } from "../../../types/workspace";
import { canMoveToCloud, movableSessions, openMoveFlow, useCloudSuggestion, useCloudSuggestionsConfig, useCloudSuggestionsEnabled } from "../hooks";
import { resetCloudSuggestionsStore, useCloudSuggestionsStore } from "../store";
import { config, suggestion } from "./fixtures";

function ws(id: string, overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return { id, workspaceId: "p1", workspaceName: "api", title: id, provider: "claude-code", status: "working", kind: "worker", updatedAt: "", prs: [], ...overrides } as WorkspaceSession;
}

function client(sessions: WorkspaceSession[], extra: WorkspaceSummary[] = []) {
	const queryClient = new QueryClient();
	queryClient.setQueryData(workspaceQueryKey, [{ id: "p1", name: "api", path: "/a", sessions }, ...extra]);
	return queryClient;
}

beforeEach(() => {
	resetCloudSuggestionsStore();
	useUiStore.setState({ moveSessionTarget: null });
});

describe("the move flow from a suggestion", () => {
	it("moves only running local workers, as the session menu does", () => {
		expect(canMoveToCloud(ws("w"))).toBe(true);
		expect(canMoveToCloud(ws("o", { kind: "orchestrator" }))).toBe(false);
		expect(canMoveToCloud(ws("c", { cloud: { orgId: "o" } }))).toBe(false);
		expect(canMoveToCloud(ws("r", { hostId: "h" }))).toBe(false);
		expect(canMoveToCloud(ws("m", { movedTo: { orgId: "o", sessionId: "s" } }))).toBe(false);
		expect(canMoveToCloud(ws("t", { isTerminated: true }))).toBe(false);
	});

	it("resolves ids against the local daemon's sessions only", () => {
		const queryClient = client([ws("w1"), ws("w2", { isTerminated: true })], [{ id: "c", name: "cloud", path: "", kind: "cloud", sessions: [ws("w3", { cloud: { orgId: "o" } })] }]);
		expect(movableSessions(queryClient, ["w1", "w2", "w3", "missing"]).map((s) => s.id)).toEqual(["w1"]);
	});

	it("opens the existing move dialog for one session and watches for its move", () => {
		const s = suggestion({ targetSessionIds: ["w1"] });
		expect(openMoveFlow(client([ws("w1")]), ["w1"], "orchestrator_chat", s)).toBe(1);
		expect(useUiStore.getState().moveSessionTarget?.id).toBe("w1");
		expect(useCloudSuggestionsStore.getState().pendingMove).toMatchObject({ sessionIds: ["w1"], surface: "orchestrator_chat", suggestion: s });
	});

	it("opens the batch move for several", () => {
		expect(openMoveFlow(client([ws("w1"), ws("w2")]), ["w1", "w2"], "session_list")).toBe(2);
		expect(useCloudSuggestionsStore.getState().batchMove).toEqual({ sessionIds: ["w1", "w2"], suggestion: undefined, surface: "session_list" });
		expect(useUiStore.getState().moveSessionTarget).toBeNull();
	});

	it("opens nothing when nothing can move", () => {
		expect(openMoveFlow(client([ws("w1", { isTerminated: true })]), ["w1"], "session_list")).toBe(0);
		expect(useCloudSuggestionsStore.getState().batchMove).toBeUndefined();
		expect(useUiStore.getState().moveSessionTarget).toBeNull();
	});
});

describe("surface hooks", () => {
	it("picks the suggestion for a surface and session", () => {
		const card = suggestion();
		const banner = suggestion({ ruleId: "parallel_sessions", surface: "session_list", subjectSessionId: undefined });
		act(() => useCloudSuggestionsStore.getState().publish({ visible: [card, banner], signals: {}, now: 0 }));
		expect(renderHook(() => useCloudSuggestion("orchestrator_chat", "o1")).result.current).toBe(card);
		expect(renderHook(() => useCloudSuggestion("orchestrator_chat", "o2")).result.current).toBeNull();
		expect(renderHook(() => useCloudSuggestion("session_list")).result.current).toBe(banner);
		expect(renderHook(() => useCloudSuggestion("lid_setting")).result.current).toBeNull();
	});

	it("exposes the server's config and the switch", () => {
		const { result } = renderHook(() => useCloudSuggestionsConfig());
		expect(result.current.tileCopySplitPct).toBe(50);
		act(() => useCloudSuggestionsStore.getState().publish({ visible: [], signals: { config: config({ tileCopySplitPct: 0 }) }, now: 0 }));
		expect(result.current.tileCopySplitPct).toBe(0);
		const toggle = renderHook(() => useCloudSuggestionsEnabled());
		expect(toggle.result.current[0]).toBe(true);
		act(() => toggle.result.current[1](false));
		expect(toggle.result.current[0]).toBe(false);
	});
});
