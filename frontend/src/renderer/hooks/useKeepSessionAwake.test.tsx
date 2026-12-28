import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";

const h = vi.hoisted(() => ({ setSessionKeepAwake: vi.fn() }));
vi.mock("../lib/cloud-cp/renderer-client", () => ({
	createRendererCloudCpClient: () => ({ setSessionKeepAwake: h.setSessionKeepAwake }),
}));

import { useKeepSessionAwake } from "./useKeepSessionAwake";

const until = "2026-12-17T16:00:00Z";
const listKey = ["cloud-sessions", "https://cp.test", "org-1"];
const directKey = ["cloud-session", "https://cp.test", "org-1", "s-1"];
const sharedKey = ["cloud-shared-workspaces", "https://cp.test"];
const session = { id: "s-1", cloud: { orgId: "org-1" } } as unknown as WorkspaceSession;

beforeEach(() => { h.setSessionKeepAwake.mockReset(); });

it("puts the new keep-awake time on the session wherever the menu can read it", async () => {
	const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "https://cp.test" });
	queryClient.setQueryData(listKey, [{ id: "s-2" }]);
	queryClient.setQueryData(directKey, { id: "s-1" });
	queryClient.setQueryData(sharedKey, [{ id: "w-1", sessions: [{ id: "s-1", cloud: { orgId: "org-2" } }, { id: "s-3", cloud: { orgId: "org-2" } }] }]);
	h.setSessionKeepAwake.mockResolvedValue({ sessionId: "s-1", keepAwakeUntil: until });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	const { result } = renderHook(() => useKeepSessionAwake(), { wrapper });
	await act(() => result.current.mutateAsync({ session, minutes: 240 }));
	expect(h.setSessionKeepAwake).toHaveBeenCalledWith("org-1", "s-1", 240, { extendOnly: true });
	expect(queryClient.getQueryData(listKey)).toEqual([{ id: "s-2" }]);
	expect(queryClient.getQueryData(directKey)).toEqual({ id: "s-1", keepAwakeUntil: until });
	const [shared] = queryClient.getQueryData<WorkspaceSummary[]>(sharedKey) ?? [];
	expect(shared.sessions.map((candidate) => candidate.cloud?.keepAwakeUntil)).toEqual([until, undefined]);
});

it("treats a start answered without a deadline as failed and reads the sessions again", async () => {
	const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "https://cp.test" });
	queryClient.setQueryData(directKey, { id: "s-1" });
	h.setSessionKeepAwake.mockResolvedValue({ sessionId: "s-1" });
	const invalidate = vi.spyOn(queryClient, "invalidateQueries");
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	const { result } = renderHook(() => useKeepSessionAwake(), { wrapper });
	await act(async () => { await expect(result.current.mutateAsync({ session, minutes: 240 })).rejects.toThrow("did not say"); });
	expect(queryClient.getQueryData(directKey)).toEqual({ id: "s-1" });
	expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-session"] });
});
