import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { unsettledMoveKey, useUnfinishedMoveStore, useUnsettledMoveStore } from "../lib/move-finish";
import { combinableWith } from "../lib/orchestrator-places";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";

const state = vi.hoisted(() => ({ projects: [] as object[], sessionsLoading: false }));

vi.mock("./useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: state.projects }),
	useRemoteWorkspaces: () => ({ data: [] }),
	useCloudSessionsLoading: () => state.sessionsLoading,
}));
vi.mock("./useCloudOffering", () => ({ useCloudOffering: () => ({ features: ["project-computers"] }) }));
vi.mock("./useCloudMeUserId", () => ({ useCloudMeUserId: () => "me" }));
vi.mock("../lib/api-client", async (importOriginal) => ({ ...(await importOriginal<object>()), apiClient: { GET: async () => ({ data: { hostId: "h1", projects: [] } }) } }));

import { useOrchestratorHome, useOrchestratorPlaces } from "./useOrchestratorPlaces";

const orchestrator = (id: string) => ({ id, kind: "orchestrator", status: "idle", title: id, branch: "", workspaceId: "", workspaceName: "", createdAt: "2026-12-25T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z" }) as unknown as WorkspaceSession;
const identity = { name: "Ops", color: "blue", setUp: true, nameSet: true, orchestratorId: "orc_1" };
const here = { id: "here", name: "here", path: "/code/here", repoKey: "github.com/acme/app", identity, sessions: [orchestrator("l1")] } as unknown as WorkspaceSummary;
const there = { id: "there", name: "there", kind: "cloud", path: "", repoKey: "github.com/acme/app", cloudOrgId: "org", cloudCreatedByUserId: "me", identity, sessions: [orchestrator("c1")] } as unknown as WorkspaceSummary;
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
const read = () => renderHook(() => useOrchestratorPlaces([here, there]), { wrapper }).result.current;

describe("useOrchestratorPlaces while an orchestrator moves to Cloud", () => {
	beforeEach(() => {
		useUnsettledMoveStore.setState({ moves: {} });
		useUnfinishedMoveStore.setState({ moves: [] });
	});

	it("shows two running orchestrators as two, and offers to combine them", () => {
		const places = read();
		expect(places.doubles).toHaveLength(1);
		expect(combinableWith(here, [here, there], places, "me")).toBe(there);
	});

	it.each([
		["while it moves", () => useUnsettledMoveStore.getState().set(unsettledMoveKey(undefined, "l1"), { moveId: "m1" } as never)],
		["until this computer has let go of it", () => useUnfinishedMoveStore.setState({ moves: [{ kind: "complete", sessionId: "l1", moveId: "m1", orgId: "org", cloudSessionId: "c1" }] as never })],
	])("counts it once %s, at its new place", (_, moving) => {
		moving();
		const places = read();
		expect(places.doubles).toEqual([]);
		expect(places.homeOf(here)).toBe(there);
		expect(places.placesOf(there)).toEqual([there, here]);
		expect(combinableWith(there, [here, there], places, "me")).toBeUndefined();
	});
});

describe("useOrchestratorHome", () => {
	const ended = { ...here, sessions: [{ ...orchestrator("l1"), isTerminated: true, status: "terminated" }] } as WorkspaceSummary;
	const open = () => renderHook(() => useOrchestratorHome(state.projects[1] as WorkspaceSummary), { wrapper });

	it("stays on the page that is open until Cloud's sessions are read, then says where it runs", () => {
		// Cloud's projects arrive before their sessions: for a moment nothing seems to run there.
		const unread = { ...there, sessions: [] } as WorkspaceSummary;
		state.projects = [ended, unread];
		state.sessionsLoading = true;
		const { result, rerender } = open();
		expect(result.current).toMatchObject({ home: unread, settling: true, key: "here", left: undefined });
		state.projects = [ended, there];
		state.sessionsLoading = false;
		rerender();
		expect(result.current).toMatchObject({ home: there, settling: false, key: "here", left: [ended] });
	});

	it("doesn't make an orchestrator with one place wait for Cloud", () => {
		const alone = { ...ended, identity: { ...identity, orchestratorId: "orc_9" } } as WorkspaceSummary;
		state.projects = [there, alone];
		state.sessionsLoading = true;
		expect(open().result.current).toMatchObject({ home: alone, settling: false });
	});
});
