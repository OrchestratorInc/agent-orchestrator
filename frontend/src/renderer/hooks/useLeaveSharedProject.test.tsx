import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp/errors";
import type { WorkspaceSummary } from "../types/workspace";

const { leaveMock, navigateMock } = vi.hoisted(() => ({ leaveMock: vi.fn(), navigateMock: vi.fn() }));

vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: { leaveSharedGrant: leaveMock }, ready: true, baseUrl: "https://cp.test" }) }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigateMock,
}));

import { isSharedLeavePending, setSharedLeavePending, sharedLeaveKey } from "../lib/shared-leave";
import { useUiStore } from "../stores/ui-store";
import { SHARED_LEAVE_UNDO_MS, useLeaveSharedProject } from "./useLeaveSharedProject";
import { sharedCloudWorkspacesQueryKey } from "./useWorkspaceQuery";

const shared = (id: string, share: WorkspaceSummary["shared"]): WorkspaceSummary => ({
	id,
	name: `Project ${id}`,
	kind: "cloud",
	path: "",
	cloudOrgId: "org-owner",
	sessions: [],
	shared: share,
});

const linkProject = shared("p-link", {
	byName: "Priya",
	wholeProject: { byName: "Priya", grantId: "g-project", source: "link" },
	sessions: { s1: { grantId: "g-s1", source: "direct" } },
});
const otherProject = shared("p-other", { wholeProject: { grantId: "g-other", source: "direct" } });
const teamProject = shared("p-team", { wholeProject: { grantId: "g-team", source: "team", viaTeamName: "Platform" } });

/** What the control plane lists; the read leaves out pending leaves, as the real query does. */
let server: WorkspaceSummary[];
let serverUnreachable: boolean;

function setup() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
	const key = [...sharedCloudWorkspacesQueryKey, "https://cp.test"];
	queryClient.setQueryDefaults(sharedCloudWorkspacesQueryKey, {
		queryFn: async () => {
			if (serverUnreachable) throw new Error("offline");
			return server.filter((item) => !isSharedLeavePending(sharedLeaveKey(item.cloudOrgId, item.id)));
		},
	});
	queryClient.setQueryData(key, server);
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	const view = renderHook(() => useLeaveSharedProject(), { wrapper });
	const listed = () => queryClient.getQueryData<WorkspaceSummary[]>(key)?.map((item) => item.id);
	return { leave: view.result.current, listed };
}

const toasts = () => useUiStore.getState().globalToasts;
const waitOutUndo = () => act(async () => { await vi.advanceTimersByTimeAsync(SHARED_LEAVE_UNDO_MS); });

beforeEach(() => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	server = [linkProject, otherProject, teamProject];
	serverUnreachable = false;
	leaveMock.mockReset().mockImplementation(async (grantId: string) => {
		// The control plane drops the project once its grants are left.
		server = server.filter((item) => item.shared?.wholeProject?.grantId !== grantId);
	});
	navigateMock.mockReset().mockResolvedValue(undefined);
	useUiStore.getState().clearGlobalToast();
});

afterEach(() => {
	for (const item of [linkProject, otherProject, teamProject]) setSharedLeavePending(sharedLeaveKey(item.cloudOrgId, item.id), false);
	vi.useRealTimers();
});

describe("useLeaveSharedProject", () => {
	it("hides the project at once and sends every own grant only after the undo window", async () => {
		const { leave, listed } = setup();
		act(() => leave(linkProject));
		expect(listed()).toEqual(["p-other", "p-team"]);
		expect(toasts().at(-1)).toMatchObject({ title: "Left Project p-link", tone: "success", durationMs: SHARED_LEAVE_UNDO_MS, action: { label: "Undo" } });
		expect(leaveMock).not.toHaveBeenCalled();
		expect(navigateMock).not.toHaveBeenCalled();

		await waitOutUndo();
		expect(leaveMock.mock.calls.map(([grantId]) => grantId).sort()).toEqual(["g-project", "g-s1"]);
		expect(listed()).toEqual(["p-other", "p-team"]);
		expect(isSharedLeavePending(sharedLeaveKey("org-owner", "p-link"))).toBe(false);
		expect(toasts().some((toast) => toast.tone === "error")).toBe(false);
	});

	it("sends nothing on Undo and brings the project back", async () => {
		const { leave, listed } = setup();
		act(() => leave(linkProject));
		await act(async () => { toasts().at(-1)?.action?.run(); });
		await waitOutUndo();
		expect(leaveMock).not.toHaveBeenCalled();
		expect(listed()).toEqual(["p-link", "p-other", "p-team"]);
	});

	it("puts the row back in its place on Undo even when the control plane can't be reached", async () => {
		const { leave, listed } = setup();
		act(() => leave(otherProject));
		expect(listed()).toEqual(["p-link", "p-team"]);
		serverUnreachable = true;
		await act(async () => { toasts().at(-1)?.action?.run(); });
		expect(listed()).toEqual(["p-link", "p-other", "p-team"]);
		await waitOutUndo();
		expect(leaveMock).not.toHaveBeenCalled();
	});

	it("takes Undo away once the leave is sent, and a late Undo does nothing", async () => {
		const { leave, listed } = setup();
		act(() => leave(otherProject));
		const offered = toasts().at(-1)!;
		await waitOutUndo();
		expect(leaveMock).toHaveBeenCalledWith("g-other");
		// The toast with Undo was replaced by one without it.
		expect(toasts().filter((toast) => toast.dedupeKey === offered.dedupeKey)).toEqual([
			expect.objectContaining({ title: "Left Project p-other", tone: "success" }),
		]);
		expect(toasts().find((toast) => toast.dedupeKey === offered.dedupeKey)?.action).toBeUndefined();
		// A toast kept open past the window (hovered) can still be clicked: nothing comes back.
		await act(async () => { offered.action?.run(); });
		expect(listed()).toEqual(["p-link", "p-team"]);
	});

	it("leaves the page first when it shows the project", () => {
		const { leave } = setup();
		act(() => leave(otherProject, { viewing: true }));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/", replace: true });
	});

	it("counts a grant already gone as left", async () => {
		leaveMock.mockImplementation(async (grantId: string) => {
			server = server.filter((item) => item.shared?.wholeProject?.grantId !== grantId);
			throw new CloudCpError("not found", { status: 404 });
		});
		const { leave, listed } = setup();
		act(() => leave(otherProject));
		await waitOutUndo();
		expect(listed()).toEqual(["p-link", "p-team"]);
		expect(toasts().some((toast) => toast.tone === "error")).toBe(false);
	});

	it("brings the project back with an error when the leave fails", async () => {
		leaveMock.mockRejectedValue(new CloudCpError("Server error", { status: 500 }));
		const { leave, listed } = setup();
		act(() => leave(otherProject));
		await waitOutUndo();
		expect(listed()).toEqual(["p-link", "p-other", "p-team"]);
		expect(toasts().at(-1)).toMatchObject({ title: "Could not leave Project p-other", tone: "error", body: "Server error" });
	});

	it("reports a project still shared after the leave (an older control plane answers 404)", async () => {
		leaveMock.mockRejectedValue(new CloudCpError("not found", { status: 404 }));
		const { leave, listed } = setup();
		act(() => leave(otherProject));
		await waitOutUndo();
		expect(listed()).toEqual(["p-link", "p-other", "p-team"]);
		expect(toasts().at(-1)).toMatchObject({ title: "Could not leave Project p-other", tone: "error" });
	});

	it("brings the project back with an error when it can't confirm the leave took", async () => {
		// An older control plane: 404, and the grant stays. The list can't be read either.
		leaveMock.mockImplementation(async () => {
			serverUnreachable = true;
			throw new CloudCpError("not found", { status: 404 });
		});
		const { leave, listed } = setup();
		act(() => leave(otherProject));
		await waitOutUndo();
		expect(listed()).toEqual(["p-link", "p-other", "p-team"]);
		expect(toasts().at(-1)).toMatchObject({ title: "Could not leave Project p-other", tone: "error" });
	});

	it("does nothing for a project shared through a team", async () => {
		const { leave, listed } = setup();
		act(() => leave(teamProject));
		await waitOutUndo();
		expect(leaveMock).not.toHaveBeenCalled();
		expect(listed()).toEqual(["p-link", "p-other", "p-team"]);
		expect(toasts()).toEqual([]);
	});
});
