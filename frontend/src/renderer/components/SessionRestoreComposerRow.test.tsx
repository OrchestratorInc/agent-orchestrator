import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useContentExpiredSessionsStore } from "../stores/content-expired-sessions-store";
import type { WorkspaceSession } from "../types/workspace";
import { SessionRestoreComposerRow, useSessionRestoreInFlight } from "./SessionRestoreComposerRow";

const { cloudRestoreMock, navigateMock, postMock } = vi.hoisted(() => ({
	cloudRestoreMock: vi.fn(),
	navigateMock: vi.fn(),
	postMock: vi.fn(),
}));

vi.mock("../hooks/useCloudCp", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks/useCloudCp")>()),
	createRendererCloudCpClient: () => ({ restoreSession: cloudRestoreMock }),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigateMock,
}));

vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceScope: () => ({ data: { project: undefined }, isLoading: false }),
	cloudSessionsQueryKey: ["cloud-sessions"],
	workspaceQueryKey: ["workspaces"],
	workspaceQueryKeyForHost: (hostId?: string) => (hostId ? ["remote-workspaces", hostId] : ["workspaces"]),
}));

vi.mock("../lib/api-client", () => ({
	apiClient: { POST: postMock },
	apiErrorCode: (error: unknown) =>
		typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined,
	apiErrorMessage: (error: unknown, fallback = "Request failed") => {
		if (error instanceof Error) return error.message;
		if (typeof error === "object" && error !== null && "message" in error) return String((error as { message: unknown }).message);
		return fallback;
	},
}));

const baseSession: WorkspaceSession = {
	id: "sess-1",
	workspaceId: "proj-1",
	workspaceName: "my-app",
	title: "do the thing",
	provider: "claude-code",
	kind: "worker",
	mode: "chat",
	branch: "ao/sess-1",
	status: "working",
	updatedAt: "2026-06-10T00:00:00Z",
	prs: [],
};

function renderRow(session: WorkspaceSession, hostId?: string, readOnly?: boolean, movedTo?: object) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	if (movedTo) queryClient.setQueryData(["session-moved-to", session.hostId ?? hostId ?? "local", session.id, true], { movedTo });
	return render(
		<QueryClientProvider client={queryClient}>
			<SessionRestoreComposerRow session={session} hostId={hostId} readOnly={readOnly} />
		</QueryClientProvider>,
	);
}

describe("SessionRestoreComposerRow", () => {
	beforeEach(() => {
		navigateMock.mockReset();
		postMock.mockReset();
		cloudRestoreMock.mockReset();
		useContentExpiredSessionsStore.setState({ ids: {} });
	});

	it("renders nothing for an active session", () => {
		const { container } = renderRow(baseSession);
		expect(container).toBeEmptyDOMElement();
	});

	it("offers no restore for a session that continues on another computer", () => {
		const { container } = renderRow({ ...baseSession, isTerminated: true, status: "terminated" }, undefined, false, { hostId: "h_b", sessionId: "web-9" });
		expect(container).toBeEmptyDOMElement();
	});

	it("renders a floating composer row for a terminated session and restores on click", async () => {
		const user = userEvent.setup();
		let finishRestore!: (value: { data: { sessionId: string }; error: undefined }) => void;
		postMock.mockReturnValue(
			new Promise((resolve) => {
				finishRestore = resolve;
			}),
		);
		renderRow({ ...baseSession, isTerminated: true, status: "terminated" });

		const region = screen.getByRole("region", { name: "Restore session" });
		expect(region).toHaveClass("chat-composer-tasks");
		const button = screen.getByRole("button", { name: "Restore session" });
		expect(button).toBeVisible();

		await user.click(button);
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/restore", {
			params: { path: { sessionId: "sess-1" } },
		});
		expect(await screen.findByRole("button", { name: "Restoring session" })).toBeDisabled();

		finishRestore({ data: { sessionId: "sess-1" }, error: undefined });
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Restore session" })).not.toBeDisabled();
		});
	});

	it("tells the composer a restore is running until it settles", async () => {
		const user = userEvent.setup();
		let finishRestore!: (value: { data: { sessionId: string }; error: undefined }) => void;
		postMock.mockReturnValue(new Promise((resolve) => {
			finishRestore = resolve;
		}));
		const session: WorkspaceSession = { ...baseSession, isTerminated: true, status: "terminated" };
		function Composer() {
			return <p data-testid="composer">{useSessionRestoreInFlight(session) ? "Restoring session" : "Send a message to restore this session"}</p>;
		}
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<SessionRestoreComposerRow session={session} />
				<Composer />
			</QueryClientProvider>,
		);
		expect(screen.getByTestId("composer")).toHaveTextContent("Send a message to restore this session");
		await user.click(screen.getByRole("button", { name: "Restore session" }));
		await waitFor(() => expect(screen.getByTestId("composer")).toHaveTextContent("Restoring session"));
		finishRestore({ data: { sessionId: "sess-1" }, error: undefined });
		await waitFor(() => expect(screen.getByTestId("composer")).toHaveTextContent("Send a message to restore this session"));
	});

	it.each([true, false])("restores the session shown, not one with its ID that only a Cloud lookup has (Cloud: %s)", async (cloud) => {
		cloudRestoreMock.mockResolvedValue({});
		postMock.mockResolvedValue({ data: { sessionId: "sess-1" }, error: undefined });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const lookupKey = ["cloud-session", "https://cp", "org-1", "sess-1"];
		queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "https://cp" });
		queryClient.setQueryData(["cloud-sessions", "https://cp", "org-1", "user-1"], []);
		queryClient.setQueryData(lookupKey, { id: "sess-1", kind: "worker", workerEpoch: 3, isTerminated: true });
		render(
			<QueryClientProvider client={queryClient}>
				<SessionRestoreComposerRow session={{ ...baseSession, isTerminated: true, status: "terminated", cloud: cloud ? { orgId: "org-1" } : undefined }} />
			</QueryClientProvider>,
		);

		await userEvent.click(screen.getByRole("button", { name: "Restore session" }));

		if (!cloud) {
			await waitFor(() => expect(postMock).toHaveBeenCalled());
			expect(cloudRestoreMock).not.toHaveBeenCalled();
			return;
		}
		await waitFor(() => expect(cloudRestoreMock).toHaveBeenCalledWith("org-1", "sess-1"));
		await waitFor(() => expect(queryClient.getQueryState(lookupKey)?.isInvalidated).toBe(true));
		expect(postMock).not.toHaveBeenCalled();
	});

	it.each<[string, WorkspaceSession]>([
		[
			"a shared cloud session",
			{ ...baseSession, isTerminated: true, status: "terminated", cloud: { orgId: "org-1", shared: true } },
		],
		[
			"a session moved to cloud",
			{ ...baseSession, isTerminated: true, status: "terminated", movedTo: { orgId: "org-1", sessionId: "cloud-1" } },
		],
		[
			"a cloud session moved away",
			{ ...baseSession, isTerminated: true, status: "terminated", cloud: { orgId: "org-1", movedAway: true } },
		],
	])("renders nothing for %s", (_label, session) => {
		const { container } = renderRow(session);
		expect(container).toBeEmptyDOMElement();
	});

	it("renders nothing for a cloud session with expired content", () => {
		useContentExpiredSessionsStore.getState().mark("sess-1");
		const { container } = renderRow({ ...baseSession, isTerminated: true, status: "terminated", cloud: { orgId: "org-1" } });
		expect(container).toBeEmptyDOMElement();
	});

	it("renders nothing when readOnly is true", () => {
		const { container } = renderRow({ ...baseSession, isTerminated: true, status: "terminated" }, undefined, true);
		expect(container).toBeEmptyDOMElement();
	});

	it("shows daemon restore errors inline in the floating row", async () => {
		const user = userEvent.setup();
		postMock.mockResolvedValue({ data: undefined, error: { message: "worktree missing" } });
		renderRow({ ...baseSession, isTerminated: true, status: "terminated" });

		await user.click(screen.getByRole("button", { name: "Restore session" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("worktree missing");
	});

	it("opens the unavailable dialog when the session is not resumable", async () => {
		const user = userEvent.setup();
		postMock.mockResolvedValue({ data: undefined, error: { code: "SESSION_NOT_RESUMABLE", message: "not resumable" } });
		renderRow({ ...baseSession, isTerminated: true, status: "terminated" });

		await user.click(screen.getByRole("button", { name: "Restore session" }));

		expect(await screen.findByRole("dialog")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("treats SESSION_NOT_RESTORABLE as already live without showing an error alert", async () => {
		const user = userEvent.setup();
		postMock.mockResolvedValue({ data: undefined, error: { code: "SESSION_NOT_RESTORABLE", message: "already live" } });
		renderRow({ ...baseSession, isTerminated: true, status: "terminated" });

		await user.click(screen.getByRole("button", { name: "Restore session" }));

		await waitFor(() => {
			expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/restore", {
				params: { path: { sessionId: "sess-1" } },
			});
		});
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});
});
