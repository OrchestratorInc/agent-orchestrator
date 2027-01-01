import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sharedCloudWorkspacesQueryKey } from "../hooks/useWorkspaceQuery";
import { CloudCpError } from "../lib/cloud-cp";
import { useLeaveShareSupportStore, type LeaveShareTarget } from "../lib/leave-share";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { LeaveShareDialog } from "./LeaveShareDialog";

const mocks = vi.hoisted(() => ({
	navigate: vi.fn(),
	userId: "u-me",
	params: {} as { projectId?: string; sessionId?: string; hostId?: string },
	client: { leaveSharedProject: vi.fn(), leaveSharedSession: vi.fn() },
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate, useParams: () => mocks.params }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ ready: true, client: mocks.client, baseUrl: "https://cp.test", userId: mocks.userId }) }));

const listKey = [...sharedCloudWorkspacesQueryKey, "https://cp.test", "u-me"];

function sharedSession(id: string): WorkspaceSession {
	return { id, title: id, workspaceId: "proj-1", cloud: { orgId: "org-2", shared: true } } as WorkspaceSession;
}

const wholeProject: WorkspaceSummary = {
	id: "proj-1",
	name: "Project One",
	cloudOrgId: "org-2",
	kind: "cloud",
	shared: { byName: "Alice", wholeProject: { byName: "Alice", source: "direct" }, sessions: {} },
	sessions: [sharedSession("s-1"), sharedSession("s-2")],
} as unknown as WorkspaceSummary;

const other: WorkspaceSummary = { ...wholeProject, id: "proj-2", name: "Other", sessions: [] } as WorkspaceSummary;

function mount(target: LeaveShareTarget, workspaces: WorkspaceSummary[] = [wholeProject, other]) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(listKey, workspaces);
	useUiStore.setState({ leaveShareTarget: target });
	render(<QueryClientProvider client={queryClient}><LeaveShareDialog /></QueryClientProvider>);
	return queryClient;
}

const projectTarget: LeaveShareTarget = { kind: "project", orgId: "org-2", projectId: "proj-1", name: "Project One" };

beforeEach(() => {
	mocks.navigate.mockReset().mockResolvedValue(undefined);
	mocks.client.leaveSharedProject.mockReset().mockResolvedValue(undefined);
	mocks.client.leaveSharedSession.mockReset().mockResolvedValue(undefined);
	mocks.params = {};
	mocks.userId = "u-me";
	useLeaveShareSupportStore.setState({ unsupported: false });
	useUiStore.getState().clearGlobalToast();
});

afterEach(() => {
	cleanup();
	useUiStore.setState({ leaveShareTarget: null });
});

describe("LeaveShareDialog", () => {
	it("asks in plain words and leaves nothing on Cancel", async () => {
		mount(projectTarget);
		expect(screen.getByRole("dialog", { name: "Leave Project One?" })).toBeTruthy();
		expect(screen.getByText("You'll lose access to Project One and every worker in it. The owner can invite you again.")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(useUiStore.getState().leaveShareTarget).toBeNull();
		expect(mocks.client.leaveSharedProject).not.toHaveBeenCalled();
	});

	it("leaves a project, takes it off the list at once and goes home from its page", async () => {
		mocks.params = { projectId: "proj-1" };
		const queryClient = mount(projectTarget);
		const otherKey = [...sharedCloudWorkspacesQueryKey, "https://cp.test", "other-user"];
		queryClient.setQueryData(otherKey, [wholeProject]);
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		await waitFor(() => expect(mocks.client.leaveSharedProject).toHaveBeenCalledWith("org-2", "proj-1"));
		await waitFor(() => expect(queryClient.getQueryData<WorkspaceSummary[]>(listKey)?.map((workspace) => workspace.id)).toEqual(["proj-2"]));
		expect(queryClient.getQueryData(otherKey)).toEqual([wholeProject]);
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/", replace: true });
		expect(useUiStore.getState().leaveShareTarget).toBeNull();
		expect(useUiStore.getState().globalToast).toMatchObject({ title: "You left Project One" });
	});

	it("applies a late leave only to the account that confirmed it", async () => {
		let resolve!: () => void;
		mocks.client.leaveSharedProject.mockReturnValue(new Promise<void>((done) => { resolve = done; }));
		mocks.params = { projectId: "proj-1" };
		const queryClient = mount(projectTarget);
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		await waitFor(() => expect(mocks.client.leaveSharedProject).toHaveBeenCalled());
		mocks.userId = "another";
		const otherKey = [...sharedCloudWorkspacesQueryKey, "https://cp.test", mocks.userId];
		queryClient.setQueryData(otherKey, [wholeProject]);
		useUiStore.setState({ leaveShareTarget: { ...projectTarget } });
		await screen.findByRole("dialog");
		resolve();
		await waitFor(() => expect(queryClient.getQueryData(listKey)).toEqual([other]));
		expect(queryClient.getQueryData(otherKey)).toEqual([wholeProject]);
		expect(mocks.navigate).not.toHaveBeenCalled();
	});

	it("takes a left project off the list with the sessions shared on their own, and leaves their page", async () => {
		mocks.params = { projectId: "proj-1", sessionId: "s-2" };
		const withOwnSession = {
			...wholeProject,
			shared: { ...wholeProject.shared, sessions: { "s-2": { byName: "Bob", source: "direct" } } },
		} as WorkspaceSummary;
		const queryClient = mount(projectTarget, [withOwnSession, other]);
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		await waitFor(() => expect(queryClient.getQueryData<WorkspaceSummary[]>(listKey)?.map((workspace) => workspace.id)).toEqual(["proj-2"]));
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/", replace: true });
	});

	it("leaves the page of a left project's session even when a refresh already dropped it from the lists", async () => {
		mocks.params = { projectId: "proj-1", sessionId: "s-1" };
		mount(projectTarget, [other]);
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: "/", replace: true }));
	});

	it("leaves the page of a left session even when a refresh already dropped it from the lists", async () => {
		mocks.params = { sessionId: "s-1" };
		mount({ kind: "session", orgId: "org-2", projectId: "proj-1", sessionId: "s-1", name: "s-1" }, [other]);
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: "/", replace: true }));
	});

	it("leaves one session of a project shared as a whole: the project stays, and its board replaces the session", async () => {
		mocks.params = { projectId: "proj-1", sessionId: "s-1" };
		const queryClient = mount({ kind: "session", orgId: "org-2", projectId: "proj-1", sessionId: "s-1", name: "s-1" });
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		await waitFor(() => expect(mocks.client.leaveSharedSession).toHaveBeenCalledWith("org-2", "s-1"));
		await waitFor(() => expect(queryClient.getQueryData<WorkspaceSummary[]>(listKey)?.[0]?.sessions.map((session) => session.id)).toEqual(["s-2"]));
		expect(queryClient.getQueryData<WorkspaceSummary[]>(listKey)?.map((workspace) => workspace.id)).toEqual(["proj-1", "proj-2"]);
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" }, replace: true });
	});

	it("leaves one session without leaving the page of another", async () => {
		mocks.params = { sessionId: "s-9" };
		const sessionsOnly = {
			...wholeProject,
			shared: { byName: "Alice", sessions: { "s-1": { byName: "Alice" }, "s-2": { byName: "Alice" } } },
		} as WorkspaceSummary;
		const queryClient = mount({ kind: "session", orgId: "org-2", projectId: "proj-1", sessionId: "s-1", name: "s-1" }, [sessionsOnly]);
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		await waitFor(() => expect(mocks.client.leaveSharedSession).toHaveBeenCalledWith("org-2", "s-1"));
		await waitFor(() => expect(queryClient.getQueryData<WorkspaceSummary[]>(listKey)?.[0]?.sessions.map((session) => session.id)).toEqual(["s-2"]));
		expect(mocks.navigate).not.toHaveBeenCalled();
	});

	it("hides the action when the control plane predates leaving (404), and changes nothing", async () => {
		mocks.client.leaveSharedProject.mockRejectedValue(new CloudCpError("Not Found", { status: 404 }));
		const queryClient = mount(projectTarget);
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		await waitFor(() => expect(useLeaveShareSupportStore.getState().unsupported).toBe(true));
		expect(useUiStore.getState().leaveShareTarget).toBeNull();
		expect(useUiStore.getState().globalToast).toMatchObject({ title: "This AO Cloud can't leave shares yet. Try again after it updates." });
		expect(queryClient.getQueryData<WorkspaceSummary[]>(listKey)?.map((workspace) => workspace.id)).toEqual(["proj-1", "proj-2"]);
	});

	it("treats a coded 404 as already gone: off the list, and Leave stays available", async () => {
		mocks.params = { projectId: "proj-1" };
		mocks.client.leaveSharedProject.mockRejectedValue(new CloudCpError("The requested resource was not found.", { status: 404, code: "not_found" }));
		const queryClient = mount(projectTarget);
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		await waitFor(() => expect(queryClient.getQueryData<WorkspaceSummary[]>(listKey)?.map((workspace) => workspace.id)).toEqual(["proj-2"]));
		expect(useLeaveShareSupportStore.getState().unsupported).toBe(false);
		expect(useUiStore.getState().leaveShareTarget).toBeNull();
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/", replace: true });
	});

	it("goes home from the board of a project whose last shared session was left", async () => {
		mocks.params = { projectId: "proj-1" };
		const oneSession = {
			...wholeProject,
			shared: { byName: "Alice", sessions: { "s-1": { byName: "Alice" } } },
			sessions: [sharedSession("s-1")],
		} as WorkspaceSummary;
		const queryClient = mount({ kind: "session", orgId: "org-2", projectId: "proj-1", sessionId: "s-1", name: "s-1" }, [oneSession]);
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		await waitFor(() => expect(queryClient.getQueryData<WorkspaceSummary[]>(listKey)).toEqual([]));
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/", replace: true });
	});

	it("shows the control plane's reason in the dialog when it refuses", async () => {
		mocks.client.leaveSharedProject.mockRejectedValue(new CloudCpError(
			"You're a member of this project's workspace, so it isn't shared with you and there's nothing to leave. To stop seeing it, leave the workspace.",
			{ status: 409, code: "share_leave_member" },
		));
		mount(projectTarget);
		await userEvent.click(screen.getByRole("button", { name: "Leave" }));
		expect((await screen.findByRole("alert")).textContent).toContain("leave the workspace");
		expect(useUiStore.getState().leaveShareTarget).toEqual(projectTarget);
		expect(useLeaveShareSupportStore.getState().unsupported).toBe(false);
	});
});
