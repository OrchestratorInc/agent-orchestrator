import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MoveSessionDialog } from "./MoveSessionDialog";
import { useUiStore } from "../stores/ui-store";
import { aoBridge } from "../lib/bridge";
import { CloudCpError } from "../lib/cloud-cp";
import { resetFinishLoopForTests, useUnfinishedMoveStore, useUnsettledMoveHereStore, useUnsettledMoveStore } from "../lib/move-finish";
import { TooltipProvider } from "./ui/tooltip";
import type { WorkspaceSession } from "../types/workspace";

type Reply = { data?: unknown; error?: unknown; response?: { status: number } };
type PostReply = Reply | (() => Reply | Promise<Reply>);

const { daemon, navigate, cloud, uploadCloudTranscript } = vi.hoisted(() => ({
	daemon: {
		posts: {} as Record<string, PostReply>, repo: "", preview: {} as Reply, artifacts: {} as Reply, transcript: {} as Reply, targets: {} as Reply, progress: {} as Reply, agents: [] as unknown[],
		localProjects: [] as { id: string }[], postCalls: [] as { path: string; body: unknown }[], defaultBranch: "main",
		// The host each daemon client was asked for: undefined or "local" for this computer.
		hosts: [] as (string | undefined)[],
		// GitHub's current name and id for a renamed origin (canonicalRepo, canonicalRepoId).
		canonical: {} as Record<string, unknown>,
	},
	uploadCloudTranscript: vi.fn(),
	navigate: vi.fn(),
	cloud: {
		features: [] as string[], keepsArtifacts: false, projects: [] as unknown[], sessions: [] as unknown[], createSession: vi.fn(), signedIn: true, connections: [] as unknown[],
		// The signed-in organization (null while it loads) and account.
		orgId: "org-1" as string | null, userId: "user-1",
		getSessionStart: vi.fn(), previewSessionMove: vi.fn(), exportSessionMove: vi.fn(), getSessionMoveExport: vi.fn(), cancelSessionMove: vi.fn(), restartSessionAgent: vi.fn(), deleteSession: vi.fn(), createProject: vi.fn(),
		// The organization's GitHub App: its installations and the repositories they grant.
		installations: [] as unknown[], appRepos: [] as unknown[],
		listGitHubInstallations: vi.fn(), listGitHubRepositories: vi.fn(), createGitHubProject: vi.fn(), listProjects: vi.fn(),
		startGitHubInstallation: vi.fn(), syncGitHubInstallation: vi.fn(),
		// The organization's billing: whether self-serve billing applies, and its summary.
		selfServeBilling: false, billing: undefined as unknown,
	},
}));

vi.mock("../lib/host-clients", () => ({
	clientForSessionHost: (host?: string) => {
		daemon.hosts.push(host);
		return {
		GET: vi.fn(async (path: string) =>
			path === "/api/v1/sessions/{sessionId}/move/preview"
				? daemon.preview
				: path === "/api/v1/sessions/{sessionId}/move/artifacts"
				? daemon.artifacts
				: path === "/api/v1/sessions/{sessionId}/move/transcript"
					? daemon.transcript
					: path === "/api/v1/sessions/move/targets"
						? daemon.targets
					: path === "/api/v1/sessions/move/progress"
						? daemon.progress
						: { data: { project: { id: "app", name: "app", defaultBranch: daemon.defaultBranch, repo: daemon.repo, ...daemon.canonical } } }),
		POST: vi.fn(async (path: string, init?: { body?: unknown }) => {
			daemon.postCalls.push({ path, body: init?.body });
			const reply = daemon.posts[path];
			return typeof reply === "function" ? reply() : reply ?? { error: { code: "UNEXPECTED", message: path } };
		}),
		};
	},
	labelForHost: (host: string) => (host === "box-a" ? "Box A" : undefined),
}));
vi.mock("../lib/navigate-to-session", () => ({ useNavigateToSession: () => navigate }));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: cloud.signedIn ? cloud : null, baseUrl: "http://cp.test", userId: cloud.signedIn ? cloud.userId : "" }),
}));
vi.mock("../lib/cloud-attachments", () => ({ uploadCloudTranscript }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: cloud.signedIn && cloud.orgId ? { id: cloud.orgId } : undefined }) }));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: cloud.features, artifacts: cloud.keepsArtifacts, chatHarnesses: ["claude-code"], selfServeBilling: cloud.selfServeBilling }) }));
vi.mock("../hooks/useCloudBilling", () => ({ useCloudBilling: () => ({ data: cloud.billing, isPending: cloud.billing === undefined, isError: false }) }));
vi.mock("../hooks/useProviderConnections", () => ({ useProviderConnections: () => ({ data: cloud.connections, isPending: false }) }));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	useCloudProjectsQuery: () => ({ data: cloud.projects, isPending: false }),
	useCloudSessionsQuery: () => ({ data: cloud.sessions, isPending: false }),
	workspaceQueryKeyForHost: (host?: string) => ["workspace", host ?? "local"],
	cloudSessionsQueryKey: ["cloud-sessions"],
	cloudProjectsQueryKey: ["cloud-projects"],
	workspaceQueryOptions: { queryKey: ["workspace", "local"], queryFn: async () => daemon.localProjects },
}));
vi.mock("../hooks/useAgentReadinessQuery", () => ({ useEnsureAgentReadiness: () => true, useAgentReadinessQuery: () => ({ data: { agents: daemon.agents } }) }));

const session = {
	id: "app-1", title: "Fix login", workspaceId: "app", workspaceName: "app", provider: "claude-code", status: "working",
} as unknown as WorkspaceSession;

const moveReplies = {
	"/api/v1/sessions/{sessionId}/exit-agent": { data: {} },
	"/api/v1/sessions/{sessionId}/move/export": { data: { manifest: { branch: "feat/x", tip: "abc1234def", wip: true, harness: "claude-code" }, handoffNote: "note" } },
	"/api/v1/sessions/{sessionId}/move/complete": { data: {} },
};

function renderDialog(target: WorkspaceSession = session) {
	useUiStore.setState({ moveSessionTarget: target, globalToast: null });
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const tree = () => (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<MoveSessionDialog />
			</TooltipProvider>
		</QueryClientProvider>
	);
	const rendered = render(tree());
	// Renders the same dialog again, as a hook's new value would.
	return { ...rendered, again: () => rendered.rerender(tree()) };
}

/** Each create Cloud was asked for: the organization, the request and its idempotency key. */
const createsAsked = () => cloud.createSession.mock.calls.map(([org, request, options]) => [org, request, options.idempotencyKey]);

beforeEach(() => {
	navigate.mockReset();
	cloud.createSession.mockReset();
	cloud.createProject.mockReset();
	for (const fn of [cloud.createGitHubProject, cloud.listProjects, cloud.startGitHubInstallation, cloud.syncGitHubInstallation, cloud.listGitHubInstallations, cloud.listGitHubRepositories]) fn.mockReset();
	cloud.installations = [];
	cloud.selfServeBilling = false;
	cloud.billing = undefined;
	useUiStore.setState({ settingsModal: null });
	cloud.appRepos = [];
	cloud.listGitHubInstallations.mockImplementation(async () => ({ installations: cloud.installations }));
	cloud.listGitHubRepositories.mockImplementation(async () => ({ items: cloud.appRepos, page: { hasMore: false } }));
	cloud.listProjects.mockImplementation(async () => ({ items: [], page: { hasMore: false } }));
	for (const fn of [cloud.getSessionStart, cloud.previewSessionMove, cloud.exportSessionMove, cloud.getSessionMoveExport, cloud.cancelSessionMove, cloud.restartSessionAgent, cloud.deleteSession]) fn.mockReset();
	daemon.agents = [];
	daemon.progress = { data: { repositories: [] } };
	daemon.localProjects = [];
	daemon.postCalls = [];
	daemon.hosts = [];
	uploadCloudTranscript.mockReset();
	daemon.transcript = { data: { agentSessionId: "aid-1", transcriptGzip: btoa("gz") } };
	cloud.signedIn = true;
	cloud.orgId = "org-1";
	cloud.userId = "user-1";
	cloud.connections = [{ provider: "claude-code", label: "default", validationState: "valid" }];
	daemon.defaultBranch = "main";
	daemon.canonical = {};
	useUnsettledMoveStore.getState().set(":app-1", undefined);
	useUnsettledMoveStore.getState().set("box-a:app-1", undefined);
	cloud.features = ["session.branch"];
	cloud.keepsArtifacts = false;
	cloud.projects = [{ id: "cloud-proj", displayName: "app", repositoryUrl: "https://github.com/Acme/App" }];
	cloud.sessions = [];
	daemon.repo = "git@github.com:acme/app.git";
	daemon.posts = {};
	daemon.preview = { data: { branch: "feat/x", changes: [{ path: "README.md", status: "modified" }, { path: "login.go", status: "added" }] } };
	useUiStore.setState({ moveSessionTarget: null });
	useUnfinishedMoveStore.setState({ moves: [] });
	resetFinishLoopForTests();
});

/** A request that hangs until the move is cancelled or answer is called, as a long step does. */
function hanging(answer: () => unknown = () => ({ error: { code: "MOVE_CANCELLED" }, response: { status: 409 } })) {
	let release: (value: unknown) => void = () => undefined;
	const pending = new Promise<unknown>((resolve) => {
		release = resolve;
	});
	return { reply: () => pending as Promise<Reply>, end: (value: unknown = answer()) => release(value) };
}

it("shows what moves, then opens the Cloud session and closes on success", async () => {
	daemon.posts = moveReplies;
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	expect((await screen.findByTestId("move-summary")).textContent).toBe("This session moves to your app Cloud project with a summary of its conversation. It's archived on this computer.");
	expect(screen.getByText("2 uncommitted files are committed and pushed with it.")).toBeTruthy();
	// Nothing stays here, so the worktree goes, ignored files with it.
	expect(screen.getByText("Its worktree here is then removed, ignored files included.")).toBeTruthy();
	// No branch or size details anywhere.
	expect(screen.queryByText("feat/x")).toBeNull();
	expect(screen.getByRole("heading", { name: "Move this session to the cloud" })).toBeTruthy();
	// The picture is the sidebar's Projects list: a Cloud entry for the project
	// opens in, and the session moves from under the project to under it.
	const picture = screen.getByTestId("move-illustration");
	expect(picture.getAttribute("aria-hidden")).toBe("true");
	expect(picture.textContent).toContain("Fix login");
	expect(picture.textContent).toContain("app");
	await waitFor(() => {
		const entry = picture.querySelector("[data-move-cloud-project]");
		expect(entry?.querySelector("[data-cloud-mark]")).toBeTruthy();
		const session = picture.querySelector(".sidebar-tree-item");
		expect(entry && session && entry.compareDocumentPosition(session) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	}, { timeout: 3000 });
	expect(picture.querySelectorAll("[data-cloud-mark]")).toHaveLength(1);
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
	expect(cloud.createSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ projectId: "cloud-proj", branch: "feat/x" }), expect.anything());
	expect(useUiStore.getState().moveSessionTarget).toBeNull();
	expect(useUiStore.getState().globalToast?.title).toBe("Moved to cloud");
});

it("keeps the session here and offers a retry when the push fails", async () => {
	daemon.posts = {
		...moveReplies,
		"/api/v1/sessions/{sessionId}/move/export": { error: { code: "MOVE_REMOTE_AHEAD", message: "Origin's branch has commits this machine does not." } },
		"/api/v1/sessions/{sessionId}/resume-agent": { data: {} },
	};
	renderDialog();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText("Origin's branch has commits this machine does not.")).toBeTruthy();
	expect(screen.getByText("The session continues here, unchanged.")).toBeTruthy();
	expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	expect(cloud.createSession).not.toHaveBeenCalled();
});

describe("a session on a remote host", () => {
	const remote = { ...session, hostId: "box-a" } as WorkspaceSession;
	const localAuth = "Origin refused this computer's Git credentials. Check that you can fetch and push the repository here, then try again.";
	const hostAuth = "Origin refused Box A's Git credentials. Check that you can fetch and push the repository on Box A, then try again.";
	const exportPath = "/api/v1/sessions/{sessionId}/move/export";

	it("moves through that host's daemon and names the host as the source", async () => {
		daemon.posts = moveReplies;
		cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
		renderDialog(remote);
		const user = userEvent.setup();
		await screen.findByTestId("move-summary");
		await user.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
		// Stop, push and archive all ran on the remote host, in order.
		expect(daemon.postCalls.map((call) => call.path)).toEqual([
			"/api/v1/sessions/{sessionId}/exit-agent",
			exportPath,
			"/api/v1/sessions/{sessionId}/move/complete",
		]);
		expect(daemon.postCalls.find((call) => call.path === exportPath)?.body).toMatchObject({ sourceLabel: "Box A" });
		expect(daemon.hosts.length).toBeGreaterThan(0);
		expect(daemon.hosts.every((host) => host === "box-a")).toBe(true);
		expect(cloud.createSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ projectId: "cloud-proj", branch: "feat/x" }), expect.anything());
	});

	it("names the host when its preview finds origin refuses its Git credentials, and moves nothing", async () => {
		daemon.preview = { error: { code: "MOVE_ORIGIN_AUTH", message: localAuth } };
		renderDialog(remote);
		expect(await screen.findByText(hostAuth)).toBeTruthy();
		expect(screen.queryByText(localAuth)).toBeNull();
		expect(screen.queryByRole("button", { name: "Move to cloud" })).toBeNull();
		expect(daemon.postCalls).toEqual([]);
	});

	it("names the host when origin refuses its push mid-move, and the agent resumes there", async () => {
		daemon.posts = {
			...moveReplies,
			[exportPath]: { error: { code: "MOVE_ORIGIN_AUTH", message: localAuth } },
			"/api/v1/sessions/{sessionId}/resume-agent": { data: {} },
		};
		renderDialog(remote);
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
		expect(await screen.findByText(hostAuth)).toBeTruthy();
		expect(daemon.postCalls.map((call) => call.path)).toContain("/api/v1/sessions/{sessionId}/resume-agent");
		expect(cloud.createSession).not.toHaveBeenCalled();
	});

	it("keeps the recovery guidance, naming the host, when the agent there does not answer after its push is refused", async () => {
		daemon.posts = {
			...moveReplies,
			[exportPath]: { error: { code: "MOVE_ORIGIN_AUTH", message: localAuth } },
			"/api/v1/sessions/{sessionId}/resume-agent": () => {
				throw new TypeError("fetch failed");
			},
		};
		renderDialog(remote);
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
		expect(await screen.findByText(`${hostAuth} Box A didn't answer, so the outcome is unknown. Check the session before trying again.`)).toBeTruthy();
		expect(screen.queryByText("The session continues here, unchanged.")).toBeNull();
		expect(cloud.createSession).not.toHaveBeenCalled();
	});

	it("names the host, not this computer, when it does not answer", async () => {
		daemon.posts = {
			...moveReplies,
			[exportPath]: () => {
				throw new TypeError("fetch failed");
			},
		};
		renderDialog(remote);
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
		expect(await screen.findByText("Box A didn't answer, so the outcome is unknown. Check the session before trying again.")).toBeTruthy();
		expect(screen.queryByText(/This computer's Orchestrator/)).toBeNull();
	});

	it("names a host that has no label by its id", async () => {
		daemon.posts = {
			...moveReplies,
			[exportPath]: () => {
				throw new TypeError("fetch failed");
			},
		};
		renderDialog({ ...session, hostId: "box-b" } as WorkspaceSession);
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
		expect(await screen.findByText("box-b didn't answer, so the outcome is unknown. Check the session before trying again.")).toBeTruthy();
		expect(daemon.postCalls.find((call) => call.path === exportPath)?.body).toMatchObject({ sourceLabel: "box-b" });
	});

	it("leaves a Cloud refusal's text alone, even with the credentials code", async () => {
		daemon.posts = { ...moveReplies, "/api/v1/sessions/{sessionId}/resume-agent": { data: {} } };
		cloud.createSession.mockRejectedValue(new CloudCpError("Cloud could not use its Git credentials.", { status: 409, code: "MOVE_ORIGIN_AUTH" }));
		renderDialog(remote);
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
		expect(await screen.findByText("Cloud could not use its Git credentials.")).toBeTruthy();
		expect(screen.queryByText(hostAuth)).toBeNull();
	});

	it("says the artifact files stay on that host, and offers no folder on this computer", async () => {
		daemon.posts = moveReplies;
		daemon.preview = { data: { branch: "feat/x", changes: [], artifacts: { files: 12, bytes: 5 * 1024 * 1024 } } };
		cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
		renderDialog(remote);
		const user = userEvent.setup();
		expect(await screen.findByText("12 artifact files (5.0 MB) stay on Box A. They aren't available in the cloud.")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Move to cloud" }));
		expect(await screen.findByText("12 artifact files (5.0 MB) stayed on Box A.")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Open in / })).toBeNull();
	});

	it("keeps the daemon's wording for a session on this computer", async () => {
		daemon.preview = { error: { code: "MOVE_ORIGIN_AUTH", message: localAuth } };
		renderDialog();
		expect(await screen.findByText(localAuth)).toBeTruthy();
	});
});

it("keeps the agent here stopped while Cloud does not answer, and Try again finishes the move", async () => {
	daemon.posts = { ...moveReplies, "/api/v1/sessions/{sessionId}/resume-agent": { data: {} } };
	const unreachable = new Error("Error invoking remote method 'cloudCp:request': TypeError: fetch failed");
	cloud.createSession.mockRejectedValueOnce(unreachable).mockRejectedValueOnce(unreachable).mockResolvedValueOnce({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText(/Orchestrator Cloud did not answer, so the session may already be starting there/)).toBeTruthy();
	// The push already happened, so the session is not as it was.
	expect(await screen.findByText("The uncommitted files are also on GitHub, as commit abc1234 on feat/x.")).toBeTruthy();
	// Try again finishes the move, so nothing advises resuming the agent here.
	expect(screen.queryByText("The agent here is still stopped. Resume it from the session menu.")).toBeNull();
	expect(screen.queryByText("The session continues here, unchanged.")).toBeNull();
	expect(daemon.postCalls.map((call) => call.path)).not.toContain("/api/v1/sessions/{sessionId}/resume-agent");
	await user.click(screen.getByRole("button", { name: "Try again" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
	const [first, second, third] = createsAsked();
	expect(second).toEqual(first);
	expect(third).toEqual(first);
	expect(first[2]).toEqual(expect.any(String));
});

it.each([
	["a repository's work is on a branch that is not checked out", () => { daemon.preview = { error: { code: "MOVE_WRONG_BRANCH", message: "acme/docs: raw", details: { branch: "ao/work", repository: "github.com/acme/docs" } } }; }, "acme/docs: The branch ao/work has commits that aren't on GitHub, and it isn't checked out, so the move would leave them behind. Switch to it or push it, then try again."],
	["the worktree cannot move", () => { daemon.preview = { error: { code: "MOVE_LFS", message: "The move includes Git LFS files, which cannot move yet." } }; }, "The move includes Git LFS files, which cannot move yet."],
	["AO Cloud cannot start a session on a branch", () => { cloud.features = []; }, "Needs a newer Orchestrator Cloud."],
	["no Cloud project has the repository and it is not on GitHub", () => { daemon.repo = "https://gitlab.com/acme/app"; }, "Orchestrator Cloud has no project for this repository."],
	["signed out of AO Cloud", () => { cloud.signedIn = false; }, "Sign in to Orchestrator Cloud to move this session."],
	["the project has no origin", () => { daemon.repo = ""; daemon.preview = { error: { code: "MOVE_NO_ORIGIN", message: "No origin." } }; }, "No origin."],
	["a live Cloud session is on the branch", () => { cloud.sessions = [{ id: "cloud-1", projectId: "cloud-proj", branch: "feat/x", isTerminated: false, displayName: "Fix login" }]; }, "The Cloud session Fix login is already on feat/x. Archive it first."],
	["the agent is not connected in AO Cloud", () => { cloud.connections = []; }, "Claude Code isn't connected in Orchestrator Cloud. Connect it in Settings, then move."],
	["AO Cloud no longer runs the agent", () => { cloud.connections = [{ provider: "grok", label: "default", validationState: "valid" }]; }, "Orchestrator Cloud does not run Grok.", "grok"],
	["the session is on the Cloud project's default branch", () => { cloud.projects = [{ id: "cloud-proj", displayName: "app", repositoryUrl: "https://github.com/Acme/App", defaultBranch: "feat/x" }]; }, "feat/x is the Cloud project's default branch. Only a session on its own branch can move."],
	["the repository's default branch is unknown", () => { daemon.repo = "git@github.com:acme/other.git"; daemon.defaultBranch = "auto"; cloud.connections = [...cloud.connections, savedGitHubToken]; }, "Orchestrator can't tell the repository's default branch, so it can't create the Cloud project. Set the project's default branch in its settings, then move."],
])("explains, and offers no Move, when %s", async (_, setup, message, provider = "claude-code") => {
	setup();
	renderDialog({ ...session, provider: provider as WorkspaceSession["provider"] });
	expect(await screen.findByText(message)).toBeTruthy();
	await waitFor(() => expect(screen.queryByRole("button", { name: "Move to cloud" })).toBeNull());
});

it("creates the Cloud project on the default branch origin names when the project only knows \"auto\"", async () => {
	daemon.posts = moveReplies;
	daemon.repo = "git@github.com:acme/other.git";
	daemon.defaultBranch = "auto";
	daemon.preview = { data: { branch: "feat/x", defaultBranch: "trunk", changes: [] } };
	cloud.connections = [...cloud.connections, savedGitHubToken];
	cloud.createProject.mockResolvedValue({ project: { id: "cloud-new" } });
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-new", "cloud-9"));
	expect(cloud.createProject.mock.calls[0][1]).toMatchObject({ defaultBranch: "trunk" });
});

it("does not say the session is unchanged when this computer's Orchestrator does not answer", async () => {
	daemon.posts = {
		...moveReplies,
		"/api/v1/sessions/{sessionId}/move/export": () => {
			throw new TypeError("fetch failed");
		},
	};
	renderDialog();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText(/did not answer, so the outcome is unknown\. Check the session before trying again\./)).toBeTruthy();
	expect(screen.queryByText("The session continues here, unchanged.")).toBeNull();
	expect(screen.queryByText("The agent here is still stopped. Resume it from the session menu.")).toBeNull();
	expect(daemon.postCalls.map((call) => call.path)).not.toContain("/api/v1/sessions/{sessionId}/resume-agent");
	expect(cloud.createSession).not.toHaveBeenCalled();
});

it("says the outcome is unknown for a failure that is not a move error", async () => {
	// A reply without a manifest makes the move itself throw.
	daemon.posts = { ...moveReplies, "/api/v1/sessions/{sessionId}/move/export": { data: {} } };
	renderDialog();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText("The outcome is unknown. Check the session before trying again.")).toBeTruthy();
	expect(screen.queryByText("The session continues here, unchanged.")).toBeNull();
});

it("finishes a move whose Cloud create went unanswered after the dialog was closed", async () => {
	daemon.posts = moveReplies;
	const unreachable = new Error("fetch failed");
	cloud.createSession.mockRejectedValueOnce(unreachable).mockRejectedValueOnce(unreachable).mockResolvedValueOnce({ session: { id: "cloud-9" } });
	const first = renderDialog();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText(/Orchestrator Cloud did not answer/)).toBeTruthy();
	expect(useUnsettledMoveStore.getState().moves[":app-1"]?.agentWasRunning).toBe(true);
	await user.click(screen.getByRole("button", { name: "Cancel" }));
	first.unmount();
	daemon.postCalls = [];

	renderDialog();
	expect(await screen.findByText("An earlier move may already have started this session in the cloud. Moving finishes that move.")).toBeTruthy();
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
	const [a, , c] = createsAsked();
	// The same idempotency key and body, so Cloud returns the session it may have made.
	expect(c).toEqual(a);
	expect(daemon.postCalls.map((call) => call.path)).toEqual(["/api/v1/sessions/{sessionId}/move/complete"]);
	expect(useUnsettledMoveStore.getState().moves).toEqual({});
});

describe("cancelling a move to Cloud", () => {
	const cancelPath = "/api/v1/sessions/{sessionId}/move/cancel";
	const exportPath = "/api/v1/sessions/{sessionId}/move/export";
	const completePath = "/api/v1/sessions/{sessionId}/move/complete";
	const steps = () => daemon.postCalls.map((call) => call.path.split("/").at(-1));
	const moveId = (path: string, nth = -1) => (daemon.postCalls.filter((call) => call.path === path).at(nth)?.body as { moveId: string }).moveId;
	const cancelButton = () => screen.getByRole("button", { name: "Cancel" });

	/** The daemon's cancel, after which it refuses the move's requests. */
	const cancelled = (then: () => void = () => undefined) => () => {
		daemon.posts[completePath] = { error: { code: "MOVE_CANCELLED" }, response: { status: 409 } };
		then();
		return { response: { status: 204 } };
	};

	beforeEach(() => {
		cloud.features = ["session.branch", "session.moveCancel"];
		daemon.preview = { data: { branch: "feat/x", changes: [], cancellable: true } };
		daemon.posts = { ...moveReplies, "/api/v1/sessions/{sessionId}/resume-agent": { data: {} }, [cancelPath]: cancelled() };
		cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
		cloud.deleteSession.mockResolvedValue({});
	});

	async function startMove() {
		renderDialog();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
		return user;
	}

	it("ends the push, starts the agent here again, and the session can move at once", async () => {
		const pushing = hanging();
		daemon.posts[exportPath] = pushing.reply;
		daemon.posts[cancelPath] = cancelled(pushing.end);
		const user = await startMove();
		await user.click(cancelButton());
		await waitFor(() => expect(useUiStore.getState().moveSessionTarget).toBeNull());
		expect(steps().at(-1)).toBe("resume-agent");
		expect(moveId(cancelPath)).toBe(moveId(exportPath));
		expect(cloud.createSession).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast).toMatchObject({
			title: "Move cancelled",
			body: "Fix login stays on this computer, as it was. feat/x may already be on GitHub, with any uncommitted files as a commit.",
		});
		expect(useUnfinishedMoveStore.getState().moves).toEqual([]);
		// The session list may still name the cancelled move: its id is refused from now on.
		const ended = moveId(exportPath);
		daemon.posts = { ...daemon.posts, ...moveReplies };
		renderDialog({ ...session, moveStarted: ended } as WorkspaceSession);
		await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
		expect(moveId(exportPath)).not.toBe(ended);
		expect(useUiStore.getState().globalToasts.map((toast) => toast.title)).not.toContain("Move cancelled");
	});

	it.each([
		["while Cloud makes the session", () => {
			let made: (value: unknown) => void = () => undefined;
			cloud.createSession.mockReturnValue(new Promise((resolve) => { made = resolve; }));
			daemon.posts[cancelPath] = cancelled(() => made({ session: { id: "cloud-9" } }));
		}],
		["while Cloud puts several repositories in place", () => {
			const repositories = [{ repoKey: "github.com/acme/app", url: "https://github.com/acme/app", directory: "app", main: true }, { repoKey: "github.com/acme/api", url: "https://github.com/acme/api", directory: "api" }];
			cloud.features = ["session.branch", "session.repositories", "session.moveCancel"];
			cloud.projects = [{ id: "cloud-proj", displayName: "app", repositoryUrl: "https://github.com/acme/app", config: { layout: "workspace", repos: [{ url: "https://github.com/acme/api" }] } }];
			daemon.preview = { data: { branch: "feat/x", changes: [], cancellable: true, repositories } };
			const exported = moveReplies[exportPath].data;
			daemon.posts[exportPath] = { data: { ...exported, manifest: { ...exported.manifest, repositories: repositories.map((repo) => ({ ...repo, tip: "a".repeat(40), wip: true })) } } };
			cloud.getSessionStart.mockResolvedValue({ state: "starting" });
		}],
	])("deletes the Cloud session %s, and only then starts the agent here again", async (_, setup) => {
		setup();
		daemon.posts["/api/v1/sessions/{sessionId}/resume-agent"] = () => {
			expect(cloud.deleteSession).toHaveBeenCalled();
			return { data: {} };
		};
		const user = await startMove();
		await waitFor(() => expect(cloud.createSession).toHaveBeenCalled());
		await user.click(cancelButton());
		await waitFor(() => expect(useUiStore.getState().moveSessionTarget).toBeNull());
		expect(navigate).not.toHaveBeenCalled();
		expect(cloud.deleteSession.mock.calls).toMatchObject([["org-1", "cloud-9", { moveId: createsAsked()[0][2] }]]);
		expect(steps().filter((step) => step === "resume-agent")).toHaveLength(1);
		expect(useUiStore.getState().globalToast?.body).toMatch(/^Fix login stays on this computer, as it was\. The uncommitted files are also on GitHub/);
		expect(useUnsettledMoveStore.getState().moves).toEqual({});
	});

	it("goes on with a move the daemon says is too late to cancel, and says why Cancel is off", async () => {
		const recording = hanging();
		let made: (value: unknown) => void = () => undefined;
		cloud.createSession.mockReturnValue(new Promise((resolve) => { made = resolve; }));
		daemon.posts[cancelPath] = { error: { code: "MOVE_TOO_LATE" }, response: { status: 409 } };
		daemon.posts[completePath] = recording.reply;
		const user = await startMove();
		await waitFor(() => expect(cloud.createSession).toHaveBeenCalled());
		await user.click(cancelButton());
		expect(await screen.findByText("The session already runs in the cloud, so the move can't be cancelled any more.")).toBeTruthy();
		expect(cancelButton().hasAttribute("disabled")).toBe(true);
		expect(steps()).not.toContain("resume-agent");
		expect(cloud.deleteSession).not.toHaveBeenCalled();
		made({ session: { id: "cloud-9" } });
		await waitFor(() => expect(steps()).toContain("complete"));
		recording.end({ data: {} });
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
		expect(useUnfinishedMoveStore.getState().moves).toEqual([]);
	});

	it("turns Cancel off at the last step, with the reason", async () => {
		const recording = hanging();
		daemon.posts[completePath] = recording.reply;
		await startMove();
		expect(await screen.findByText("The session already runs in the cloud, so the move can't be cancelled any more.")).toBeTruthy();
		expect(cancelButton().hasAttribute("disabled")).toBe(true);
		recording.end({ data: {} });
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
	});

	it.each([
		["its Orchestrator is too old to cancel", () => { daemon.preview = { data: { branch: "feat/x", changes: [] } }; }],
		["Cloud does not offer it", () => { cloud.features = ["session.branch"]; }],
	])("hides Cancel while the session moves when %s", async (_, setup) => {
		setup();
		const pushing = hanging();
		daemon.posts[exportPath] = pushing.reply;
		await startMove();
		await waitFor(() => expect(steps()).toContain("export"));
		expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
		pushing.end({ error: { code: "MOVE_REMOTE_AHEAD", message: "ahead" } });
		expect(await screen.findByRole("button", { name: "Cancel" })).toBeTruthy();
	});

	it("puts a session back whose Cloud create got no answer", async () => {
		const unreachable = new Error("fetch failed");
		cloud.createSession.mockRejectedValueOnce(unreachable).mockRejectedValueOnce(unreachable);
		const user = await startMove();
		expect(await screen.findByText(/Orchestrator Cloud did not answer/)).toBeTruthy();
		await user.click(cancelButton());
		await waitFor(() => expect(useUiStore.getState().moveSessionTarget).toBeNull());
		// The same key returns the session the create may have made.
		const [first, , replay] = createsAsked();
		expect(replay).toEqual(first);
		expect(cloud.deleteSession.mock.calls[0]).toMatchObject(["org-1", "cloud-9", { moveId: first[2] }]);
		expect(steps().at(-1)).toBe("resume-agent");
	});

	it("keeps the agent here stopped while Cloud does not answer, goes on trying, and starts no other move meanwhile", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			let made: (value: unknown) => void = () => undefined;
			cloud.createSession.mockReturnValue(new Promise((resolve) => { made = resolve; }));
			daemon.posts[cancelPath] = cancelled(() => made({ session: { id: "cloud-9" } }));
			cloud.deleteSession.mockRejectedValue(new CloudCpError("offline", { status: 0 }));
			const first = renderDialog();
			const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
			await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
			await waitFor(() => expect(cloud.createSession).toHaveBeenCalled());
			await user.click(cancelButton());
			await vi.advanceTimersByTimeAsync(1_000);
			const busy = screen.getByRole("button", { name: "Cancelling" });
			expect(busy.hasAttribute("disabled")).toBe(true);
			await vi.advanceTimersByTimeAsync(35_000);
			await waitFor(() => expect(useUiStore.getState().moveSessionTarget).toBeNull());
			const pending = "Orchestrator hasn't heard back yet. It keeps trying to put Fix login back while the app is open, and tells you when it's done.";
			expect(useUiStore.getState().globalToast?.body).toBe(pending);
			expect(steps()).not.toContain("resume-agent");
			expect(useUnfinishedMoveStore.getState().moves).toMatchObject([{ kind: "cancel", cloudSessionId: "cloud-9", agentWasRunning: true }]);
			first.unmount();
			renderDialog();
			expect(await screen.findByText(pending)).toBeTruthy();
			expect(screen.queryByRole("button", { name: "Move to cloud" })).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});

const savedGitHubToken = { provider: "github", label: "default", validationState: "valid" };
const appInstallation = { id: "inst-1", status: "active", syncStatus: "ready", updatedAt: "2026-12-01T00:00:00Z" };
const grantedOther = { githubRepositoryId: "77", name: "other", fullName: "acme/other", htmlUrl: "https://github.com/acme/other", defaultBranch: "main", isArchived: false };

const billingSummary = (over: Record<string, unknown>) => ({ enabled: true, exempt: false, billingMode: "self_serve", plan: "free", entitled: false, ...over });

it("refuses to move without a plan before any step runs, and offers to choose one", async () => {
	daemon.posts = moveReplies;
	cloud.selfServeBilling = true;
	cloud.billing = billingSummary({ subscriptionStatus: "canceled" });
	renderDialog();
	const user = userEvent.setup();
	expect(await screen.findByText("Moving to the cloud needs a plan. Choose one, then move the session. It stays here, unchanged.")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Move to cloud" })).toBeNull();
	// No picture of a move that can't happen.
	expect(screen.queryByTestId("move-illustration")).toBeNull();
	await user.click(screen.getByRole("button", { name: "Choose a plan" }));
	expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "billing" });
	expect(useUiStore.getState().moveSessionTarget).toBeNull();
	expect(daemon.postCalls).toEqual([]);
	expect(cloud.createSession).not.toHaveBeenCalled();
	expect(cloud.createProject).not.toHaveBeenCalled();
	expect(cloud.createGitHubProject).not.toHaveBeenCalled();
});

it.each([
	["an active plan", () => billingSummary({ plan: "pro", entitled: true, subscriptionStatus: "active" }), true],
	["a trial", () => billingSummary({ plan: "pro", entitled: true, subscriptionStatus: "trialing" }), true],
	["a contract", () => billingSummary({ billingMode: "contract" }), false],
	["the internal plan (exempt)", () => billingSummary({ exempt: true, plan: "internal" }), true],
	["billing off", () => billingSummary({ enabled: false }), true],
])("moves the session for an organization on %s", async (_, summary, selfServe) => {
	daemon.posts = moveReplies;
	cloud.selfServeBilling = selfServe;
	cloud.billing = summary();
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	expect(await screen.findByTestId("move-summary")).toBeTruthy();
	expect(screen.queryByText(/needs a plan/)).toBeNull();
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
});

it("says a plan is needed and resumes the agent when Cloud refuses the session mid-move", async () => {
	daemon.posts = { ...moveReplies, "/api/v1/sessions/{sessionId}/resume-agent": { data: {} } };
	// The summary said entitled, but the plan ended before the session started.
	cloud.selfServeBilling = true;
	cloud.billing = billingSummary({ plan: "pro", entitled: true, subscriptionStatus: "active" });
	cloud.createSession.mockRejectedValue(new CloudCpError("Choose a plan to use AO Cloud.", { status: 402, code: "PLAN_REQUIRED" }));
	renderDialog();
	const user = userEvent.setup();
	expect(await screen.findByTestId("move-summary")).toBeTruthy();
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText("Moving to the cloud needs a plan.")).toBeTruthy();
	expect(screen.getByText("The agent here is running again.")).toBeTruthy();
	expect(daemon.postCalls.map((call) => call.path)).toContain("/api/v1/sessions/{sessionId}/resume-agent");
	expect(daemon.postCalls.map((call) => call.path)).not.toContain("/api/v1/sessions/{sessionId}/move/complete");
	// Both ways out: a plan, or another try.
	expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	await user.click(screen.getByRole("button", { name: "Choose a plan" }));
	expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "billing" });
});

it("says the plan's sessions are full when Cloud refuses the session for its slots, and keeps Try again", async () => {
	daemon.posts = { ...moveReplies, "/api/v1/sessions/{sessionId}/resume-agent": { data: {} } };
	cloud.selfServeBilling = true;
	cloud.billing = billingSummary({ plan: "pro", entitled: true, subscriptionStatus: "active" });
	cloud.createSession.mockRejectedValue(new CloudCpError("All worker slots are in use.", { status: 409, code: "WORKER_SLOTS_FULL" }));
	renderDialog();
	const user = userEvent.setup();
	expect(await screen.findByTestId("move-summary")).toBeTruthy();
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText("Your plan's cloud sessions are all in use. End one, or choose a bigger plan, then try again.")).toBeTruthy();
	expect(daemon.postCalls.map((call) => call.path)).toContain("/api/v1/sessions/{sessionId}/resume-agent");
	// A slot can free up, so Try again stays beside a bigger plan.
	expect(screen.getByRole("button", { name: "Choose a plan" })).toBeTruthy();
	expect(screen.getByRole("button", { name: "Try again" }).hasAttribute("disabled")).toBe(false);
});

it("says the move uses the organization's Cloud project for the repository", async () => {
	renderDialog();
	expect((await screen.findByTestId("move-summary")).textContent).toContain("to your app Cloud project");
	expect(cloud.listGitHubInstallations).not.toHaveBeenCalled();
});

it("connects a repository the GitHub App grants to Cloud through the App, with no GitHub token", async () => {
	daemon.posts = moveReplies;
	daemon.repo = "git@github.com:acme/other.git";
	cloud.installations = [appInstallation];
	cloud.appRepos = [grantedOther];
	cloud.createGitHubProject.mockResolvedValue({ project: { id: "cloud-app" } });
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	expect((await screen.findByTestId("move-summary")).textContent).toContain("to a new ");
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-app", "cloud-9"));
	expect(cloud.createGitHubProject).toHaveBeenCalledWith("org-1", { githubRepositoryId: "77", displayName: "app" }, expect.objectContaining({ idempotencyKey: expect.stringMatching(/-github-project$/) }));
	expect(cloud.createProject).not.toHaveBeenCalled();
	expect(cloud.createSession.mock.calls[0][1]).toMatchObject({ projectId: "cloud-app", branch: "feat/x" });
});

it("moves into the organization's existing Cloud project when Cloud says it has one for the repository", async () => {
	daemon.posts = moveReplies;
	daemon.repo = "git@github.com:acme/other.git";
	cloud.installations = [appInstallation];
	cloud.appRepos = [grantedOther];
	cloud.createGitHubProject.mockRejectedValue(new CloudCpError("You already have a project for this repository in this workspace.", { status: 409, code: "project_repository_exists" }));
	cloud.listProjects.mockResolvedValue({ items: [{ id: "cloud-unlisted", repositoryUrl: "https://github.com/acme/other" }], page: { hasMore: false } });
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	expect((await screen.findByTestId("move-summary")).textContent).toContain("to a new ");
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-unlisted", "cloud-9"));
	expect(cloud.createSession.mock.calls[0][1]).toMatchObject({ projectId: "cloud-unlisted" });
});

it("moves a session whose origin still has the repository's old name through the App, into its Cloud project under either name", async () => {
	daemon.posts = moveReplies;
	// The repository moved from old-owner to acme; the checkout's origin still has the old name.
	daemon.repo = "git@github.com:old-owner/other.git";
	daemon.canonical = { canonicalRepo: "acme/other", canonicalRepoId: 77 };
	cloud.installations = [appInstallation];
	cloud.appRepos = [grantedOther];
	cloud.createGitHubProject.mockRejectedValue(new CloudCpError("You already have a project for this repository in this workspace.", { status: 409, code: "project_repository_exists" }));
	// Cloud's project still has the old URL, past the first page the dialog read.
	cloud.listProjects.mockImplementation(async (_org: string, query?: { cursor?: string }) =>
		query?.cursor === "p2"
			? { items: [{ id: "cloud-unlisted", repositoryUrl: "https://github.com/old-owner/other" }], page: { hasMore: false } }
			: { items: [{ id: "cloud-else", repositoryUrl: "https://github.com/acme/else" }], page: { hasMore: true, nextCursor: "p2" } });
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	expect((await screen.findByTestId("move-summary")).textContent).toContain("to a new ");
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-unlisted", "cloud-9"));
	expect(cloud.createGitHubProject).toHaveBeenCalledWith("org-1", { githubRepositoryId: "77", displayName: "app" }, expect.anything());
});

it("asks to install the GitHub App on a repository it does not reach, and moves nothing", async () => {
	daemon.repo = "git@github.com:acme/other.git";
	cloud.installations = [appInstallation];
	cloud.appRepos = [{ ...grantedOther, githubRepositoryId: "78", fullName: "acme/else", htmlUrl: "https://github.com/acme/else" }];
	cloud.startGitHubInstallation.mockReturnValue(new Promise(() => undefined));
	renderDialog();
	const user = userEvent.setup();
	expect(await screen.findByText("Orchestrator's GitHub App can't reach acme/other yet. Install the App on acme/other, then move the session. No new repository is created.")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Move to cloud" })).toBeNull();
	await user.click(screen.getByRole("button", { name: "Install the App on acme/other" }));
	await waitFor(() => expect(cloud.startGitHubInstallation).toHaveBeenCalledWith("org-1", expect.anything()));
	expect(await screen.findByRole("button", { name: "Waiting for GitHub", busy: true })).toBeTruthy();
	expect(cloud.createProject).not.toHaveBeenCalled();
	expect(cloud.createGitHubProject).not.toHaveBeenCalled();
	expect(daemon.postCalls).toEqual([]);
});

it("checks again when the Git server went quiet while the dialog read what moves", async () => {
	const read = daemon.preview;
	daemon.preview = { error: { code: "MOVE_ORIGIN_STALLED", message: "stalled (daemon text)" } };
	renderDialog();
	const user = userEvent.setup();
	expect(await screen.findByText(/^The Git server stopped answering\./)).toBeTruthy();
	daemon.preview = read;
	await user.click(screen.getByRole("button", { name: "Try again" }));
	expect(await screen.findByRole("button", { name: "Move to cloud" })).toBeTruthy();
	expect(daemon.postCalls).toEqual([]);
});

describe("a session of several repositories", () => {
	const preview = {
		branch: "feat/x", changes: [{ path: "README.md", status: "modified", repository: "backend" }],
		repositories: [
			{ repoKey: "github.com/acme/web", url: "https://github.com/acme/web", directory: "web", main: true },
			{ repoKey: "github.com/other/api", url: "https://github.com/other/api", directory: "backend", changed: true },
		],
	};
	const web = { githubRepositoryId: "1", fullName: "acme/web", htmlUrl: "https://github.com/acme/web", private: true, defaultBranch: "main" };
	const api = { githubRepositoryId: "2", fullName: "other/api", htmlUrl: "https://github.com/other/api", private: true, defaultBranch: "main" };

	beforeEach(() => {
		cloud.features = ["session.branch", "session.repositories"];
		cloud.installations = [appInstallation];
		cloud.appRepos = [web, api];
		daemon.preview = { data: preview };
		cloud.projects = [{ id: "web-only", displayName: "web", repositoryUrl: "https://github.com/acme/web", config: {} }];
		cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
		cloud.getSessionStart.mockResolvedValue({ state: "placed" });
		cloud.createGitHubProject.mockResolvedValue({ project: { id: "cloud-both" } });
		const exported = moveReplies["/api/v1/sessions/{sessionId}/move/export"].data;
		daemon.posts = {
			...moveReplies,
			"/api/v1/sessions/{sessionId}/move/export": { data: { ...exported, manifest: { ...exported.manifest, repositories: preview.repositories.map((repo) => ({ ...repo, tip: "a".repeat(40) })) } } },
		};
	});

	it("says they move together and into a new Cloud project with all of them, never one that has only some", async () => {
		renderDialog();
		const user = userEvent.setup();
		expect(await screen.findByText("Its repositories move together: acme/web and other/api.")).toBeTruthy();
		expect(screen.getByText("The folder backend is named api in the cloud, after its repository.")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-both", "cloud-9"));
		expect(cloud.createGitHubProject.mock.calls[0][1]).toMatchObject({
			githubRepositoryId: "2", config: { layout: "workspace", repos: [{ url: "https://github.com/acme/web" }] },
		});
		expect(cloud.createSession.mock.calls[0][1].repositories).toHaveLength(2);
	});

	it.each([
		["the GitHub App cannot reach one of them", () => { cloud.appRepos = [web]; }, /can't reach other\/api yet/],
		["Orchestrator Cloud predates them", () => { cloud.features = ["session.branch"]; }, "This session has several repositories. Moving it needs a newer Orchestrator Cloud."],
	])("moves nothing and says why when %s", async (_, setup, message) => {
		setup();
		renderDialog();
		expect(await screen.findByText(message)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Move to cloud" })?.hasAttribute("disabled") ?? true).toBe(true);
		expect(daemon.postCalls).toEqual([]);
	});
});

it("asks to connect GitHub when the organization has not connected it", async () => {
	daemon.repo = "git@github.com:acme/other.git";
	renderDialog();
	expect(await screen.findByText("Orchestrator Cloud isn't connected to GitHub yet. Connect GitHub so Orchestrator Cloud can reach acme/other. No new repository is created.")).toBeTruthy();
	expect(screen.getByRole("button", { name: "Connect GitHub" })).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Move to cloud" })).toBeNull();
});

it("says what to do when Cloud reaches the repository neither through the App nor a token", async () => {
	daemon.posts = moveReplies;
	daemon.repo = "git@github.com:acme/other.git";
	cloud.connections = [...cloud.connections, savedGitHubToken];
	cloud.createProject.mockRejectedValue(new CloudCpError("No GitHub personal access token found. Please add one first.", { status: 422, code: "token_missing" }));
	renderDialog();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText("Connect acme/other to Orchestrator Cloud")).toBeTruthy();
	expect(await screen.findByText("Orchestrator Cloud can't reach this repository on GitHub. Install the Orchestrator GitHub App on it, then try again.")).toBeTruthy();
	expect(screen.getByText("The session continues here, unchanged.")).toBeTruthy();
	expect(daemon.postCalls).toEqual([]);
});

it("creates the Cloud project from the repository URL for someone with a GitHub token saved in Cloud and no App grant", async () => {
	daemon.posts = moveReplies;
	daemon.repo = "git@github.com:acme/other.git";
	cloud.connections = [...cloud.connections, savedGitHubToken];
	cloud.createProject.mockResolvedValue({ project: { id: "cloud-new" } });
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	expect((await screen.findByTestId("move-summary")).textContent).toContain("to a new ");
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-new", "cloud-9"));
	expect(cloud.createProject).toHaveBeenCalledWith(
		"org-1",
		{ displayName: "app", repositoryUrl: "https://github.com/acme/other", defaultBranch: "main" },
		expect.objectContaining({ idempotencyKey: expect.stringMatching(/-project$/) }),
	);
	expect(cloud.createGitHubProject).not.toHaveBeenCalled();
	expect(cloud.createSession.mock.calls[0][1]).toMatchObject({ projectId: "cloud-new", branch: "feat/x" });
});

it("moves the conversation when Orchestrator Cloud can resume it", async () => {
	daemon.posts = moveReplies;
	cloud.features = ["session.branch", "session.transcriptImport"];
	daemon.preview = { data: { branch: "feat/x", changes: [], transcript: { bytes: 2048 } } };
	uploadCloudTranscript.mockResolvedValue(undefined);
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	expect((await screen.findByTestId("move-summary")).textContent).toContain("and its full conversation move to");
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
	const [baseUrl, orgId, importId, harness, agentSessionId] = uploadCloudTranscript.mock.calls[0];
	expect([baseUrl, orgId, harness, agentSessionId]).toEqual(["http://cp.test", "org-1", "claude-code", "aid-1"]);
	expect(cloud.createSession.mock.calls[0][1]).toMatchObject({ transcriptImportId: importId });
	expect(useUiStore.getState().globalToast?.body).toBeFalsy();
});

it("says the full conversation moves when it has subagents", async () => {
	cloud.features = ["session.branch", "session.transcriptImport"];
	daemon.preview = { data: { branch: "feat/x", changes: [], transcript: { bytes: 2048, subagents: 2 } } };
	renderDialog();
	expect((await screen.findByTestId("move-summary")).textContent).toContain("and its full conversation move to");
	// Nothing to push and nothing withheld: the only note is that the worktree goes.
	expect(screen.getByTestId("move-notes").textContent).toBe("Its worktree here is then removed, ignored files included.");
});

it("keeps the dialog open and says why when the conversation could not upload", async () => {
	daemon.posts = moveReplies;
	cloud.features = ["session.branch", "session.transcriptImport"];
	daemon.preview = { data: { branch: "feat/x", changes: [], transcript: { bytes: 2048 } } };
	uploadCloudTranscript.mockRejectedValue(new Error("Too many uploaded conversations are waiting to be resumed. Finish or cancel a move, or wait a day."));
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText(
		"The conversation did not move to the cloud (Too many uploaded conversations are waiting to be resumed. Finish or cancel a move, or wait a day.). The session there starts from a summary note; the full conversation stays on this computer.",
	)).toBeTruthy();
	expect(cloud.createSession.mock.calls[0][1]).not.toHaveProperty("transcriptImportId");
	expect(navigate).not.toHaveBeenCalled();
	await user.click(screen.getByRole("button", { name: "Open session" }));
	expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9");
});

it("says before and after the move that the artifact files stay here", async () => {
	daemon.posts = moveReplies;
	daemon.preview = { data: { branch: "feat/x", changes: [], artifacts: { files: 12, bytes: 5 * 1024 * 1024 } } };
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	const openArtifacts = vi.spyOn(aoBridge.editorHandoff, "openArtifacts").mockResolvedValue({} as never);
	renderDialog();
	const user = userEvent.setup();
	expect(await screen.findByText("12 artifact files (5.0 MB) stay on this computer. They aren't available in the cloud.")).toBeTruthy();
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText("12 artifact files (5.0 MB) stayed on this computer.")).toBeTruthy();
	// The dialog stays until the user has read it.
	expect(navigate).not.toHaveBeenCalled();
	await user.click(screen.getByRole("button", { name: /^Open in / }));
	expect(openArtifacts).toHaveBeenCalledWith({ sessionId: "app-1", targetId: "file-manager" });
});

it("copies the artifact files to a Cloud that takes them, and names the ones that stayed", async () => {
	cloud.features = ["session.branch", "session.artifactImport"];
	daemon.artifacts = { data: { files: [{ path: "report.html", size: 5, registered: true }, { path: "clip.mp4", size: 1024 * 1024 }] } };
	daemon.posts = moveReplies;
	daemon.preview = { data: { branch: "feat/x", changes: [], artifacts: { files: 2, bytes: 1024 * 1024 + 5 } } };
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	const upload = vi.spyOn(aoBridge.cloudMove, "uploadArtifacts").mockImplementation(async ({ importId }) => ({ importId, left: [{ path: "clip.mp4", size: 1024 * 1024, reason: "too_large" }] }));
	renderDialog();
	const user = userEvent.setup();
	expect(await screen.findByText("2 artifact files (1.0 MB) are copied to the cloud with it.")).toBeTruthy();
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText("1 artifact file (1.0 MB) stayed on this computer.")).toBeTruthy();
	expect(screen.getByText("clip.mp4")).toBeTruthy();
	expect(upload).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "app-1", orgId: "org-1", account: "user-1", baseUrl: "http://cp.test", files: (daemon.artifacts.data as { files: unknown }).files }));
	expect(cloud.createSession.mock.calls[0][1]).toMatchObject({ artifactImportId: upload.mock.calls[0]![0].importId });
});

it("shows the copy of a file made after the preview, and uploads it under the recorded move's id", async () => {
	cloud.features = ["session.branch", "session.artifactImport"];
	daemon.artifacts = { data: { files: [{ path: "late.html", size: 5 }] } };
	const exportPath = "/api/v1/sessions/{sessionId}/move/export";
	daemon.posts = { ...moveReplies, [exportPath]: { data: { ...moveReplies[exportPath].data, artifacts: { files: 1, bytes: 5 } } } };
	daemon.preview = { data: { branch: "feat/x", changes: [], artifacts: { files: 0, bytes: 0 } } };
	const upload = vi.spyOn(aoBridge.cloudMove, "uploadArtifacts").mockImplementation(() => new Promise(() => {}));
	renderDialog({ ...session, moveStarted: "m-recorded" } as WorkspaceSession);
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText("Copy its artifact files")).toBeTruthy();
	await waitFor(() => expect(upload).toHaveBeenCalledWith(expect.objectContaining({ importId: "m-recorded" })));
});

it("warns before the move when the sidecar folder is over Cloud's upload limit", async () => {
	cloud.features = ["session.branch", "session.transcriptImport"];
	daemon.preview = { data: { branch: "feat/x", changes: [], transcript: { bytes: 2048, sidecarUnavailable: "too_large" } } };
	renderDialog();
	expect(await screen.findByText("Subagent transcripts and saved tool output are over Orchestrator Cloud's upload limit, so they stay on this computer.")).toBeTruthy();
});

it.each([
	["an agent Cloud cannot resume", { bytes: 0, unavailable: "unsupported" }, null],
	["a conversation over Cloud's upload limit", { bytes: 70 << 20, unavailable: "too_large" }, "The full conversation is over Orchestrator Cloud's upload limit."],
])("says a summary of the conversation moves for %s", async (_, transcript, note) => {
	cloud.features = ["session.branch", "session.transcriptImport"];
	daemon.preview = { data: { branch: "feat/x", changes: [], transcript } };
	renderDialog();
	expect((await screen.findByTestId("move-summary")).textContent).toContain("with a summary of its conversation");
	if (note) expect(screen.getByText(note)).toBeTruthy();
});

it("does not show the last preview while it reloads on reopen", async () => {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const ui = () => (
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<MoveSessionDialog />
			</TooltipProvider>
		</QueryClientProvider>
	);
	useUiStore.setState({ moveSessionTarget: session, globalToast: null });
	const view = render(ui());
	expect(await screen.findByText("2 uncommitted files are committed and pushed with it.")).toBeTruthy();
	useUiStore.setState({ moveSessionTarget: null });
	await waitFor(() => expect(screen.queryByText("2 uncommitted files are committed and pushed with it.")).toBeNull());
	daemon.preview = new Promise<Reply>(() => {}) as unknown as Reply;
	useUiStore.setState({ moveSessionTarget: session });
	view.rerender(ui());
	expect(await screen.findByText("Checking what moves")).toBeTruthy();
	expect(screen.queryByText("2 uncommitted files are committed and pushed with it.")).toBeNull();
});

it("keeps recording the move on this computer when that last step fails", async () => {
	useUnfinishedMoveStore.setState({ moves: [] });
	daemon.posts = { ...moveReplies, "/api/v1/sessions/{sessionId}/move/complete": { error: { code: "INTERNAL", message: "database is locked" } } };
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	expect(await screen.findByText(/Orchestrator keeps trying/)).toBeTruthy();
	expect(useUnfinishedMoveStore.getState().moves).toEqual([
		expect.objectContaining({ kind: "complete", sessionId: "app-1", orgId: "org-1", cloudSessionId: "cloud-9" }),
	]);
});

it("counts the uncommitted files and names the untracked ones to check for secrets", async () => {
	cloud.features = ["session.branch", "session.transcriptImport"];
	const changes = Array.from({ length: 7 }, (_, n) => ({ path: `src/file-${n}.go`, status: "modified" }));
	changes.push({ path: ".env.local", status: "added", untracked: true } as never);
	daemon.preview = { data: { branch: "feat/x", changes, transcript: { bytes: 2048 } } };
	renderDialog();
	expect(await screen.findByText("8 uncommitted files are committed and pushed with it.")).toBeTruthy();
	expect(screen.getByText("1 of them is untracked. Check it for secrets:")).toBeTruthy();
	expect(screen.getByLabelText("Untracked").textContent).toBe(".env.local");
	expect(screen.queryByText("src/file-6.go", { exact: false })).toBeNull();
	expect(screen.getByTestId("move-summary").textContent).toContain("and its full conversation move to");
});

it("says secret environment files stay on this computer", async () => {
	daemon.preview = { data: { branch: "feat/x", changes: [{ path: "README.md", status: "modified" }], withheld: [".env", "config/.env.local"] } };
	renderDialog();
	expect(await screen.findByText("2 secret files, such as .env, stay on this computer.")).toBeTruthy();
	expect(screen.getByText("1 uncommitted file is committed and pushed with it.")).toBeTruthy();
	// The archive keeps the worktree that holds them, so it must not say the worktree is removed.
	expect(screen.queryByText(/worktree here is then removed/)).toBeNull();
});

it("names the one secret environment file that stays, with nothing else to push", async () => {
	daemon.preview = { data: { branch: "feat/x", changes: [], withheld: [".env"] } };
	renderDialog();
	expect(await screen.findByText(".env stays on this computer. Secret environment files are never pushed.")).toBeTruthy();
	expect(screen.queryByText(/uncommitted file/)).toBeNull();
	expect(screen.queryByText(/worktree here is then removed/)).toBeNull();
});

it("saves the move before Cloud's create, so a relaunch finishes it under the same id", async () => {
	daemon.posts = moveReplies;
	// The app quits while the create is in flight.
	cloud.createSession.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce({ session: { id: "cloud-9" } });
	const first = renderDialog();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(cloud.createSession).toHaveBeenCalledTimes(1));
	const saved = useUnsettledMoveStore.getState().moves[":app-1"];
	expect(saved).toMatchObject({ orgId: "org-1", request: cloud.createSession.mock.calls[0][1] });
	first.unmount();
	daemon.postCalls = [];

	renderDialog();
	expect(await screen.findByText("An earlier move may already have started this session in the cloud. Moving finishes that move.")).toBeTruthy();
	await user.click(screen.getByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
	const [a, b] = createsAsked();
	expect(b).toEqual(a);
	expect(a[2]).toBe(saved?.moveId);
	expect(daemon.postCalls.map((call) => call.path)).toEqual(["/api/v1/sessions/{sessionId}/move/complete"]);
});

it("does not take up another organization's saved move while the organization loads", async () => {
	daemon.posts = moveReplies;
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	// A move another organization left unsettled for this session.
	useUnsettledMoveStore.getState().set(":app-1", {
		moveId: "m-other", orgId: "org-2", key: "k-other", accountId: "user-1",
		request: { projectId: "p-other", kind: "worker", harness: "claude-code", displayName: "other", prompt: "other", branch: "feat/other" },
	});
	// Cold cache: the organization is not known on the first render.
	cloud.orgId = null;
	const dialog = renderDialog();
	cloud.orgId = "org-1";
	dialog.again();
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
	const [orgId, request, options] = cloud.createSession.mock.calls[0];
	expect(orgId).toBe("org-1");
	expect(request).toMatchObject({ projectId: "cloud-proj", branch: "feat/x" });
	expect(options.idempotencyKey).not.toBe("k-other");
	expect(options.idempotencyKey).not.toBe("m-other");
	expect(screen.queryByText("An earlier move may already have started this session in the cloud. Moving finishes that move.")).toBeNull();
});

it("moves under the id of a move this computer recorded as pushed", async () => {
	daemon.posts = moveReplies;
	cloud.createSession.mockResolvedValue({ session: { id: "cloud-9" } });
	renderDialog({ ...session, moveStarted: "m-recorded" } as WorkspaceSession);
	const user = userEvent.setup();
	await user.click(await screen.findByRole("button", { name: "Move to cloud" }));
	await waitFor(() => expect(navigate).toHaveBeenCalledWith("cloud-proj", "cloud-9"));
	expect(daemon.postCalls.find((call) => call.path === "/api/v1/sessions/{sessionId}/move/export")?.body).toMatchObject({ moveId: "m-recorded" });
	// The recorded move left no saved create, so any it sent was refused: the
	// Cloud request takes a fresh key, never the refused one with a new body.
	const key = cloud.createSession.mock.calls[0][2].idempotencyKey;
	expect(key).toBeTruthy();
	expect(key).not.toBe("m-recorded");
});

describe("moving a Cloud session to this computer", () => {
	const cloudSession = {
		id: "cloud-1", title: "Fix login", workspaceId: "cloud-proj", workspaceName: "app", provider: "claude-code", status: "working",
		cloud: { orgId: "org-1" }, activity: { state: "active" }, autoReviewEnabled: true,
	} as unknown as WorkspaceSession;
	const tip = "3f2a91c".padEnd(40, "0");
	const local = { projectId: "app", name: "app", path: "/Users/me/code/app" };

	function renderHere(target: WorkspaceSession = cloudSession) {
		useUiStore.setState({ moveSessionTarget: target, globalToast: null });
		return render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<TooltipProvider>
					<MoveSessionDialog />
				</TooltipProvider>
			</QueryClientProvider>,
		);
	}

	beforeEach(() => {
		cloud.previewSessionMove.mockResolvedValue({
			branch: "feat/login",
			changes: [{ path: "README.md", status: "modified" }, { path: "docs/old-login.md", status: "deleted" }],
			transcript: { bytes: 524288, subagents: 2 },
		});
		cloud.exportSessionMove.mockResolvedValue({
			manifest: { sourceSessionId: "cloud-1", sourceLabel: "AO Cloud", repoKey: "github.com/acme/app", branch: "feat/login", tip, wip: true, harness: "claude-code" },
			handoffNote: "moved",
			transcript: { agentSessionId: "conv-1", projectDir: "/p", transcriptGzip: "H4sI" },
		});
		useUnsettledMoveHereStore.setState({ moves: {} });
		cloud.restartSessionAgent.mockResolvedValue({ requested: true });
		cloud.deleteSession.mockResolvedValue({ session: { id: "cloud-1", desiredState: "deleted" } });
		daemon.targets = { data: { targets: [local] } };
		daemon.posts = { "/api/v1/sessions/move/import": { data: { session: { id: "local-9" } } } };
	});

	describe("cancelled", () => {
		const cancelPath = "/api/v1/sessions/move/cancel";
		const clonePath = "/api/v1/sessions/move/clone";
		const importPath = "/api/v1/sessions/move/import";
		const askedAs = (call: number) => (cloud.exportSessionMove.mock.calls[call] as unknown as [string, string, { newMoveId: string }])[2].newMoveId;
		const steps = () => daemon.postCalls.map((call) => call.path.split("/").at(-1));
		const stays = "Fix login stays in the cloud, as it was.";
		const tooLate = "The session already runs on this computer, so the move can't be cancelled any more.";
		const cancelButton = () => screen.getByRole("button", { name: "Cancel" });
		const exportOf = (moveId: string) => ({ manifest: { sourceSessionId: "cloud-1", sourceLabel: "AO Cloud", repoKey: "github.com/acme/app", branch: "feat/login", tip, wip: true, harness: "claude-code" }, handoffNote: "moved", moveId });

		beforeEach(() => {
			cloud.features = ["session.branch", "session.moveCancel"];
			daemon.targets = { data: { targets: [local], cancellable: true } };
			daemon.posts[cancelPath] = { response: { status: 204 } };
			cloud.cancelSessionMove.mockResolvedValue({ branchMayBePushed: false, agentStopped: false });
		});

		async function startMove() {
			renderHere();
			const user = userEvent.setup();
			await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
			return user;
		}

		it("while it clones, leaves Cloud alone", async () => {
			const cloning = hanging();
			daemon.targets = { data: { targets: [], cancellable: true } };
			daemon.posts[clonePath] = cloning.reply;
			daemon.posts[cancelPath] = () => {
				cloning.end();
				return { response: { status: 204 } };
			};
			const user = await startMove();
			await user.click(cancelButton());
			await waitFor(() => expect(useUiStore.getState().moveSessionTarget).toBeNull());
			const moveIds = daemon.postCalls.map((call) => (call.body as { moveId: string }).moveId);
			expect(new Set(moveIds).size).toBe(1);
			expect(useUiStore.getState().globalToast).toMatchObject({ title: "Move cancelled", body: stays });
			expect(cloud.exportSessionMove).not.toHaveBeenCalled();
			expect(cloud.cancelSessionMove).not.toHaveBeenCalled();
		});

		it("while Cloud pushes, has Cloud start its agent again, and names the clone that stays", async () => {
			daemon.targets = { data: { targets: [], cancellable: true } };
			daemon.posts[clonePath] = { data: { projectId: "app-new" } };
			let refuse: (error: unknown) => void = () => undefined;
			cloud.exportSessionMove.mockReturnValue(new Promise((_, reject) => { refuse = reject; }));
			cloud.cancelSessionMove.mockImplementation(async () => {
				refuse(new CloudCpError("cancelled", { status: 409, code: "MOVE_CANCELLED" }));
				return { branchMayBePushed: true, agentStopped: false };
			});
			const user = await startMove();
			await waitFor(() => expect(cloud.exportSessionMove).toHaveBeenCalled());
			await user.click(cancelButton());
			await waitFor(() => expect(useUiStore.getState().moveSessionTarget).toBeNull());
			// Cloud has not named the export yet, so the cancel has the name it was asked for under.
			expect(cloud.cancelSessionMove.mock.calls[0].slice(0, 3)).toEqual(["org-1", "cloud-1", askedAs(0)]);
			// Cloud starts it itself, once the export has ended.
			expect(cloud.restartSessionAgent).not.toHaveBeenCalled();
			expect(cloud.deleteSession).not.toHaveBeenCalled();
			expect(steps()).not.toContain("import");
			expect(useUiStore.getState().globalToast).toMatchObject({
				title: "Move cancelled",
				body: `${stays} The move stopped the agent in the middle of a turn. Tell it to go on. feat/login may already be on GitHub, with any uncommitted files as a commit. app is already cloned into ~/ao/projects and stays as a project here.`,
			});
		});

		it("before Cloud answered an app that closed, names the export that one asked for", async () => {
			let refuse: (error: unknown) => void = () => undefined;
			cloud.exportSessionMove.mockReturnValue(new Promise((_, reject) => { refuse = reject; }));
			cloud.cancelSessionMove.mockImplementation(async () => {
				refuse(new CloudCpError("cancelled", { status: 409, code: "MOVE_CANCELLED" }));
				return { branchMayBePushed: false, agentStopped: false };
			});
			const closed = renderHere();
			await userEvent.setup().click(await screen.findByRole("button", { name: "Move to this computer" }));
			await waitFor(() => expect(cloud.exportSessionMove).toHaveBeenCalledTimes(1));
			closed.unmount();
			const user = await startMove();
			await waitFor(() => expect(cloud.exportSessionMove).toHaveBeenCalledTimes(2));
			expect(askedAs(1)).toBe(askedAs(0));
			await user.click(cancelButton());
			await waitFor(() => expect(cloud.cancelSessionMove).toHaveBeenCalled());
			expect(cloud.cancelSessionMove.mock.calls[0][2]).toBe(askedAs(0));
			await waitFor(() => expect(useUnsettledMoveHereStore.getState().moves).toEqual({}));
		});

		it("on a second try, names that one", async () => {
			cloud.exportSessionMove.mockRejectedValueOnce(new CloudCpError("push rejected", { status: 409 })).mockReturnValue(new Promise(() => undefined));
			const user = await startMove();
			await user.click(await screen.findByRole("button", { name: "Try again" }));
			await waitFor(() => expect(cloud.exportSessionMove).toHaveBeenCalledTimes(2));
			expect(askedAs(1)).not.toBe(askedAs(0));
			await user.click(cancelButton());
			await waitFor(() => expect(cloud.cancelSessionMove).toHaveBeenCalled());
			expect(cloud.cancelSessionMove.mock.calls[0][2]).toBe(askedAs(1));
		});

		it("while the session starts here, cancels this computer's part first and names the export", async () => {
			const importing = hanging();
			cloud.exportSessionMove.mockResolvedValue(exportOf("exp-1"));
			daemon.posts[importPath] = importing.reply;
			daemon.posts[cancelPath] = () => {
				importing.end();
				return { response: { status: 204 } };
			};
			cloud.cancelSessionMove.mockImplementation(async () => {
				expect(steps()).toContain("cancel");
				return { branchMayBePushed: true, agentStopped: false };
			});
			const user = await startMove();
			await waitFor(() => expect(steps()).toContain("import"));
			await user.click(cancelButton());
			await waitFor(() => expect(useUiStore.getState().moveSessionTarget).toBeNull());
			expect(cloud.cancelSessionMove.mock.calls[0].slice(0, 3)).toEqual(["org-1", "cloud-1", "exp-1"]);
			expect(useUiStore.getState().globalToast?.body).toContain("The uncommitted files are also on GitHub, as commit 3f2a91c on feat/login.");
			expect(useUnsettledMoveHereStore.getState().moves).toEqual({});
			expect(cloud.deleteSession).not.toHaveBeenCalled();
		});

		it("too late, finishes the move and says why Cancel is off", async () => {
			const importing = hanging();
			daemon.posts[importPath] = importing.reply;
			daemon.posts[cancelPath] = { error: { code: "MOVE_TOO_LATE" }, response: { status: 409 } };
			const user = await startMove();
			await waitFor(() => expect(steps()).toContain("import"));
			await user.click(cancelButton());
			expect(await screen.findByText(tooLate)).toBeTruthy();
			expect(cancelButton().hasAttribute("disabled")).toBe(true);
			expect(cloud.cancelSessionMove).not.toHaveBeenCalled();
			importing.end({ data: { session: { id: "local-9" } } });
			await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
			expect(cloud.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1");
		});

		it("is not offered while the Cloud session is deleted, with the reason", async () => {
			let deleted: (value: unknown) => void = () => undefined;
			cloud.deleteSession.mockReturnValue(new Promise((resolve) => { deleted = resolve; }));
			await startMove();
			expect(await screen.findByText(tooLate)).toBeTruthy();
			expect(cancelButton().hasAttribute("disabled")).toBe(true);
			deleted({});
			await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		});

		it("is hidden from the first step when Cloud does not offer it", async () => {
			cloud.features = ["session.branch"];
			daemon.targets = { data: { targets: [], cancellable: true } };
			daemon.posts[clonePath] = hanging().reply;
			await startMove();
			await waitFor(() => expect(daemon.postCalls.map((call) => call.path)).toContain(clonePath));
			expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
		});
	});

	it("keeps the Cloud session, and says so, when an artifact file did not arrive here", async () => {
		const files = [{ path: "report.html", size: 5, sha256: "a" }, { path: "clip.mp4", size: 1024 * 1024, sha256: "b" }];
		const exportedNow = await cloud.exportSessionMove();
		cloud.exportSessionMove.mockResolvedValue({ ...exportedNow, artifacts: { complete: true, files } });
		cloud.previewSessionMove.mockResolvedValue({ branch: "feat/login", changes: [], transcript: { bytes: 1, subagents: 0 }, artifacts: { files: 2, bytes: 1024 * 1024 + 5 } });
		vi.spyOn(aoBridge.cloudMove, "downloadArtifacts").mockResolvedValue({ files: [{ path: "report.html", registered: false }], left: [{ path: "clip.mp4", size: 1024 * 1024, reason: "unreachable" }] });
		renderHere();
		const user = userEvent.setup();
		expect(await screen.findByText("2 files, 1.0 MB")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toContain("1 artifact file (1.0 MB) didn't arrive here. The Cloud session is kept, with its agent stopped, because it has the file. clip.mp4"));
		expect(cloud.deleteSession).not.toHaveBeenCalled();
	});

	it("says no artifact files came when Cloud did not list them, and keeps the Cloud session", async () => {
		cloud.keepsArtifacts = true;
		renderHere();
		await userEvent.setup().click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(useUiStore.getState().globalToast).toMatchObject({
			body: expect.stringContaining("didn't list this session's artifact files, so none were copied here. The Cloud session is kept"), durationMs: 0,
		}));
		expect(cloud.deleteSession).not.toHaveBeenCalled();
	});

	it("shows the copy of a file made after the preview", async () => {
		const exportedNow = await cloud.exportSessionMove();
		cloud.exportSessionMove.mockResolvedValue({ ...exportedNow, artifacts: { complete: true, files: [{ path: "late.html", size: 5, sha256: "a" }] } });
		vi.spyOn(aoBridge.cloudMove, "downloadArtifacts").mockImplementation(() => new Promise(() => {}));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("Copy its artifact files")).toBeTruthy();
	});

	it("shows what moves, then opens the session here and deletes the Cloud one", async () => {
		renderHere();
		const user = userEvent.setup();
		expect(await screen.findByText("feat/login")).toBeTruthy();
		expect(screen.getByText("~/code/app")).toBeTruthy();
		expect(screen.getByText("Full transcript with 2 subagents, 512 KB")).toBeTruthy();
		expect(screen.getByText("Working. Moving stops it first.")).toBeTruthy();
		expect(screen.getByText("D docs/old-login.md")).toBeTruthy();
		expect(screen.getByText(/The Cloud session is then deleted, ignored files such as \.env included\./)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(cloud.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1");
		expect(useUiStore.getState().globalToast).toMatchObject({ title: "Moved to this computer", body: "Fix login continues in app." });
	});

	it.each([
		["the branch is checked out here", () => {
			daemon.targets = { data: { targets: [{ ...local, refusal: { code: "MOVE_BRANCH_CHECKED_OUT", message: "feat/login is checked out here by Fix login (old). Archive that session first." } }] } };
		}, "feat/login is checked out here by Fix login (old). Archive that session first."],
		["the agent is not set up here", () => { daemon.agents = [{ id: "claude-code", label: "Claude Code", effectiveReadiness: "not_ready" }]; }, "Claude Code isn't set up on this computer. Set it up in Settings, then move."],
		["the sandbox cannot be reached", () => { cloud.previewSessionMove.mockRejectedValue(new CloudCpError("worker offline", { status: 503 })); }, "Orchestrator Cloud can't reach this session's sandbox. Try again in a moment."],
	])("explains why it cannot move when %s", async (_, setup, message) => {
		setup();
		renderHere();
		expect(await screen.findByText(message)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Move to this computer" })?.hasAttribute("disabled") ?? true).toBe(true);
	});

	it("clones the repository when no project here has it, then moves into it", async () => {
		daemon.targets = { data: { targets: [] } };
		daemon.posts = {
			"/api/v1/sessions/move/clone": { data: { projectId: "app-new" } },
			"/api/v1/sessions/move/import": { data: { session: { id: "local-9" } } },
		};
		renderHere();
		const user = userEvent.setup();
		expect(await screen.findByText("New clone in ~/ao/projects")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app-new", "local-9"));
		expect(cloud.exportSessionMove).toHaveBeenCalled();
	});

	it("clones every repository of a session of several into one workspace, and refuses an older daemon", async () => {
		cloud.features = ["session.branch", "session.repositories"];
		const repositories = [
			{ repoKey: "github.com/acme/app", url: "https://github.com/acme/app", directory: "app", main: true },
			{ repoKey: "github.com/other/api", url: "https://github.com/other/api", directory: "api" },
		];
		cloud.previewSessionMove.mockResolvedValue({ branch: "feat/login", changes: [], repositories });
		daemon.targets = { data: { targets: [] } };
		const { unmount } = renderHere();
		expect(await screen.findByText("This session has several repositories. Restart Orchestrator to finish its update, then move the session.")).toBeTruthy();
		unmount();
		daemon.targets = { data: { targets: [], repositories: true } };
		let answer: (reply: Reply) => void = () => undefined;
		daemon.posts = { "/api/v1/sessions/move/clone": () => new Promise<Reply>((resolve) => { answer = resolve; }) };
		daemon.progress = { data: { repositories: [{ repository: "acme/app", done: true }, { repository: "other/api", phase: "receiving_objects", percent: 45, bytes: 3 * 1024 * 1024 }] } };
		renderHere();
		const user = userEvent.setup();
		expect(await screen.findByText("acme/app and other/api")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("other/api (2 of 2): Downloading 45% · 3.0 MB")).toBeTruthy();
		answer({ error: { code: "CLONE_FAILED", message: "other/api could not be cloned." } });
		expect(await screen.findByText("other/api could not be cloned.")).toBeTruthy();
		expect(daemon.postCalls[0].body).toMatchObject({ remoteUrl: "https://github.com/acme/app", workspaceRemoteUrls: ["https://github.com/other/api"], name: "app" });
		expect(cloud.previewSessionMove).toHaveBeenCalledWith("org-1", "cloud-1", { looseFiles: true, repositories: true });
		expect(cloud.exportSessionMove).not.toHaveBeenCalled();
	});

	it("names the files a move would delete, and shows them again when they change before it moves", async () => {
		const preview = { branch: "feat/login", changes: [] };
		cloud.previewSessionMove.mockResolvedValueOnce({ ...preview, looseFiles: { id: "set-1", total: 1, paths: ["PLAN.md"] } });
		cloud.previewSessionMove.mockResolvedValue({ ...preview, looseFiles: { id: "set-2", total: 102, paths: ["PLAN.md", "notes/"] } });
		cloud.exportSessionMove.mockRejectedValueOnce(new CloudCpError("refused (CP text)", { status: 409, code: "MOVE_LOOSE_FILES" }));
		renderHere();
		const user = userEvent.setup();
		expect(await screen.findByText("1 file or folder is in no repository, so it doesn't move. It is deleted with the Cloud session.")).toBeTruthy();
		expect(screen.getByText("PLAN.md")).toBeTruthy();
		expect(cloud.previewSessionMove).toHaveBeenCalledWith("org-1", "cloud-1", { looseFiles: true });
		await user.click(screen.getByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("The files that would be deleted with the Cloud session changed. Check the list, then try again.")).toBeTruthy();
		expect(screen.getByText("notes/")).toBeTruthy();
		expect(screen.getByText("and 100 more")).toBeTruthy();
		expect(cloud.exportSessionMove).toHaveBeenLastCalledWith("org-1", "cloud-1", expect.objectContaining({ looseFilesId: "set-1", newMoveId: expect.any(String) }));
		expect(cloud.deleteSession).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(cloud.exportSessionMove).toHaveBeenLastCalledWith("org-1", "cloud-1", expect.objectContaining({ looseFilesId: "set-2", newMoveId: expect.any(String) }));
	});

	it("agrees only to the files it showed, when the preview was read again behind a failed attempt", async () => {
		const preview = { branch: "feat/login", changes: [] };
		cloud.previewSessionMove.mockImplementation(async (_org: string, _session: string, options: { repositories?: boolean }) =>
			({ ...preview, looseFiles: options.repositories ? { id: "unseen", total: 2, paths: ["PLAN.md", "unseen.md"] } : { id: "seen", total: 1, paths: ["PLAN.md"] } }));
		cloud.exportSessionMove.mockImplementationOnce(async () => {
			cloud.features = ["session.branch", "session.repositories"];
			throw new CloudCpError("The worker did not answer in time.", { status: 504, code: "WORKER_TIMEOUT" });
		});
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(cloud.previewSessionMove).toHaveBeenCalledTimes(2));
		await user.click(await screen.findByRole("button", { name: "Try again" }));
		await waitFor(() => expect(cloud.exportSessionMove).toHaveBeenCalledTimes(2));
		expect(cloud.exportSessionMove).toHaveBeenLastCalledWith("org-1", "cloud-1", expect.objectContaining({ looseFilesId: "seen", newMoveId: expect.any(String) }));
	});

	it("stays closable while it reads the changed files again, and reads them again when that fails", async () => {
		const preview = { branch: "feat/login", changes: [] };
		let fail: (error: Error) => void = () => undefined;
		cloud.previewSessionMove.mockResolvedValueOnce({ ...preview, looseFiles: { id: "set-1", total: 1, paths: ["PLAN.md"] } });
		cloud.previewSessionMove.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
		cloud.previewSessionMove.mockResolvedValue({ ...preview, looseFiles: { id: "set-2", total: 1, paths: ["LATER.md"] } });
		cloud.exportSessionMove.mockRejectedValueOnce(new CloudCpError("refused (CP text)", { status: 409, code: "MOVE_LOOSE_FILES" }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(cloud.previewSessionMove).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(false));
		expect(screen.queryByText("PLAN.md")).toBeNull();
		fail(new CloudCpError("worker offline", { status: 503 }));
		expect(await screen.findByText("Orchestrator Cloud can't reach this session's sandbox. Try again in a moment.")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByText("LATER.md")).toBeTruthy();
		expect(cloud.exportSessionMove).toHaveBeenCalledTimes(1);
	});

	it("moves into the project the picker shows when the files changed after a clone", async () => {
		const clone = { projectId: "app-new", name: "app-new", path: "/Users/me/ao/projects/app" };
		daemon.targets = { data: { targets: [] } };
		daemon.posts["/api/v1/sessions/move/clone"] = () => {
			daemon.targets = { data: { targets: [local, clone] } };
			daemon.localProjects = [{ id: "app-new" }];
			return { data: { projectId: "app-new" } };
		};
		// A project added here meanwhile reloads the list the picker was filled from.
		daemon.posts["/api/v1/sessions/move/import"] = () => {
			daemon.localProjects = [...daemon.localProjects, { id: "added" }];
			daemon.posts["/api/v1/sessions/move/import"] = { data: { session: { id: "local-9" } } };
			return { error: { code: "MOVE_ORIGIN_STALLED", message: "stalled" }, response: { status: 409 } };
		};
		cloud.exportSessionMove.mockRejectedValueOnce(new CloudCpError("refused (CP text)", { status: 409, code: "MOVE_LOOSE_FILES" }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect((await screen.findByRole("combobox", { name: "Project" })).textContent).toContain("app-new");
		await user.click(screen.getByRole("combobox", { name: "Project" }));
		await user.click(await screen.findByRole("option", { name: /~\/code\/app/ }));
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByText(/^The Git server stopped answering\./)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(daemon.postCalls.filter((call) => call.path === "/api/v1/sessions/move/import").map((call) => (call.body as { projectId: string }).projectId)).toEqual(["app", "app"]);
	});

	it("tries again though Cloud's preview, read again behind the failed move, fails", async () => {
		const read = await cloud.previewSessionMove();
		cloud.previewSessionMove.mockReset();
		cloud.previewSessionMove.mockResolvedValueOnce(read);
		cloud.previewSessionMove.mockRejectedValue(new CloudCpError("worker offline", { status: 503 }));
		cloud.exportSessionMove.mockImplementationOnce(async () => {
			cloud.features = ["session.branch", "session.repositories"];
			throw new CloudCpError("The worker did not answer in time.", { status: 504, code: "WORKER_TIMEOUT" });
		});
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(cloud.previewSessionMove).toHaveBeenCalledTimes(2));
		const retry = await screen.findByRole("button", { name: "Try again" });
		await waitFor(() => expect(retry.hasAttribute("disabled")).toBe(false));
		await user.click(retry);
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
	});

	it("checks the projects here again when the Git server went quiet", async () => {
		daemon.targets = { data: { targets: [{ ...local, refusal: { code: "MOVE_ORIGIN_STALLED", message: "stalled (daemon text)" } }] } };
		renderHere();
		const user = userEvent.setup();
		expect(await screen.findByText(/^The Git server stopped answering\./)).toBeTruthy();
		daemon.targets = { data: { targets: [local] } };
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
	});

	it("moves into the cloned project on Try again after a later step fails", async () => {
		daemon.targets = { data: { targets: [] } };
		daemon.posts = {
			// The clone adds a project, so the workspace list changes under the dialog.
			"/api/v1/sessions/move/clone": () => {
				daemon.localProjects = [{ id: "app-new" }];
				return { data: { projectId: "app-new" } };
			},
			"/api/v1/sessions/move/import": { data: { session: { id: "local-9" } } },
		};
		cloud.exportSessionMove.mockRejectedValueOnce(new CloudCpError("push rejected", { status: 409 }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		const retry = await screen.findByRole("button", { name: "Try again" });
		await waitFor(() => expect(retry.hasAttribute("disabled")).toBe(false));
		await user.click(retry);
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app-new", "local-9"));
		expect(daemon.postCalls.filter((call) => call.path === "/api/v1/sessions/move/clone")).toHaveLength(1);
		expect(daemon.postCalls.find((call) => call.path === "/api/v1/sessions/move/import")?.body).toMatchObject({ projectId: "app-new" });
	});

	it("explains and disables Move when AO Cloud cannot push a session's branch", async () => {
		cloud.features = [];
		renderHere();
		expect(await screen.findByText("Needs a newer Orchestrator Cloud.")).toBeTruthy();
		await waitFor(() => expect(screen.getByRole("button", { name: "Move to this computer" }).hasAttribute("disabled")).toBe(true));
		expect(cloud.exportSessionMove).not.toHaveBeenCalled();
	});

	it("says nothing moved when the clone fails", async () => {
		daemon.targets = { data: { targets: [] } };
		daemon.posts = { "/api/v1/sessions/move/clone": { error: { code: "CLONE_EMPTY_REPOSITORY", message: "Orchestrator needs a repository with at least one commit." } } };
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("Orchestrator needs a repository with at least one commit.")).toBeTruthy();
		expect(screen.getByText("Clone acme/app into ~/ao/projects")).toBeTruthy();
		expect(screen.getByText("Nothing moved. The session stays in the cloud as it was.")).toBeTruthy();
		expect(cloud.exportSessionMove).not.toHaveBeenCalled();
	});

	it("starts the Cloud agent again and names the pushed commit when this computer refuses", async () => {
		daemon.posts = { "/api/v1/sessions/move/import": { error: { code: "MOVE_LOCAL_AHEAD", message: "feat/login here has commits that Orchestrator Cloud's does not. Push them first." }, response: { status: 409 } } };
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("feat/login here has commits that Orchestrator Cloud's does not. Push them first.")).toBeTruthy();
		expect(screen.getByText("The uncommitted files are also on GitHub, as commit 3f2a91c on feat/login.")).toBeTruthy();
		expect(screen.getByText("The session continues in the cloud and its agent is running again.")).toBeTruthy();
		expect(cloud.restartSessionAgent).toHaveBeenCalledWith("org-1", "cloud-1");
		expect(cloud.deleteSession).not.toHaveBeenCalled();
	});

	it("says a session in Chat carries on in Cloud and takes messages again when the move fails", async () => {
		// Cloud answers agent/restart for a session in Chat with requested: false.
		cloud.restartSessionAgent.mockResolvedValue({ requested: false });
		daemon.posts = { "/api/v1/sessions/move/import": { error: { code: "MOVE_LOCAL_AHEAD", message: "feat/login here has commits that Orchestrator Cloud's does not. Push them first." }, response: { status: 409 } } };
		renderHere({ ...cloudSession, mode: "chat" } as WorkspaceSession);
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("feat/login here has commits that Orchestrator Cloud's does not. Push them first.")).toBeTruthy();
		expect(screen.getByText("The session continues in the cloud, and its Chat takes messages again.")).toBeTruthy();
		expect(screen.queryByText("The session continues in the cloud and its agent is running again.")).toBeNull();
		expect(screen.queryByText("The session stays in the cloud, but its agent is stopped. Restart it from the session.")).toBeNull();
		expect(cloud.restartSessionAgent).toHaveBeenCalledWith("org-1", "cloud-1");
	});

	it("keeps the Cloud session and says so when part of the conversation did not move", async () => {
		daemon.posts = { "/api/v1/sessions/move/import": { data: { session: { id: "local-9" }, conversationIncomplete: true } } };
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(cloud.deleteSession).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast?.body).toBe(
			"Fix login continues in app. The Cloud session is kept, with its agent stopped, because part of its conversation did not move here.",
		);
	});

	it("finishes a mismatched effort import locally without retrying it against another Cloud export", async () => {
		const exported = await cloud.exportSessionMove();
		cloud.exportSessionMove.mockResolvedValue({ ...exported, manifest: { ...exported.manifest, interface: "terminal", effort: "" } });
		daemon.posts = { "/api/v1/sessions/move/import": { data: { session: { id: "local-9", effort: "high" } } } };
		renderHere();
		await userEvent.setup().click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(useUiStore.getState().globalToast?.body).toContain("This computer could not apply the provider’s default reasoning effort. The Cloud copy is still available with its agent stopped.");
		expect(useUnsettledMoveHereStore.getState().moves).toEqual({});
		expect(cloud.deleteSession).not.toHaveBeenCalled();
		expect(cloud.restartSessionAgent).not.toHaveBeenCalled();
	});

	it("keeps deleting the Cloud copy when that last step fails", async () => {
		useUnfinishedMoveStore.setState({ moves: [] });
		cloud.deleteSession.mockRejectedValue(new CloudCpError("busy", { status: 503 }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText(/Fix login runs on this computer\. .*Orchestrator keeps trying/)).toBeTruthy();
		expect(useUnfinishedMoveStore.getState().moves).toEqual([expect.objectContaining({ kind: "delete-cloud", orgId: "org-1", cloudSessionId: "cloud-1" })]);
		await user.click(screen.getByRole("button", { name: "Open session" }));
		expect(navigate).toHaveBeenCalledWith("app", "local-9");
	});
	it("marks Cloud's untracked files, which the move commits and pushes too", async () => {
		cloud.previewSessionMove.mockResolvedValue({
			branch: "feat/login",
			changes: [{ path: "README.md", status: "modified" }, { path: "scratch/creds.json", status: "added", untracked: true }],
			transcript: { bytes: 524288, subagents: 2 },
		});
		renderHere();
		expect((await screen.findByText("scratch/creds.json", { exact: false })).closest("li")?.textContent).toBe("?? scratch/creds.json");
		expect(screen.getByText("?? marks untracked files. They are committed and pushed too, so check them for secrets.")).toBeTruthy();
	});

	it("tries again after Cloud's export timed out, and moves", async () => {
		cloud.exportSessionMove.mockRejectedValueOnce(new CloudCpError("The worker did not answer in time.", { status: 504, code: "WORKER_TIMEOUT" }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("The worker did not answer in time.")).toBeTruthy();
		expect(cloud.restartSessionAgent).toHaveBeenCalledTimes(1);
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(cloud.exportSessionMove).toHaveBeenCalledTimes(2);
		expect(daemon.postCalls.filter((call) => call.path === "/api/v1/sessions/move/import")).toHaveLength(1);
	});

	it("says Orchestrator Cloud is still exporting, and keeps the export's id for Try again", async () => {
		cloud.exportSessionMove.mockResolvedValue({ status: "running", moveId: "exp-1", branchMayBePushed: true });
		cloud.getSessionMoveExport.mockReturnValue(new Promise(() => {}));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("Orchestrator Cloud is still stopping the agent and pushing feat/login. This can take a few minutes.")).toBeTruthy();
		expect(Object.values(useUnsettledMoveHereStore.getState().moves)).toEqual([expect.objectContaining({ exportMoveId: "exp-1" })]);
	});

	it("names the branch Orchestrator Cloud may have pushed when its export timed out", async () => {
		cloud.exportSessionMove.mockRejectedValue(new CloudCpError("AO Cloud started this move but did not finish it in time.", {
			status: 504, code: "MOVE_EXPORT_TIMED_OUT", details: { moveId: "exp-1", branchMayBePushed: true },
		}));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText(/^feat\/login may already be pushed to GitHub, with the session's uncommitted work as a WIP commit\. Nothing moved to this computer\./)).toBeTruthy();
		expect(cloud.restartSessionAgent).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	});

	it("keeps Cloud's agent stopped on Try again after an unanswered import, and remembers that past a relaunch", async () => {
		let imports = 0;
		daemon.posts = {
			"/api/v1/sessions/move/import": () => {
				imports++;
				// The first import got no answer; Try again's replay fails with a server error.
				if (imports === 1) throw new Error("connection reset");
				return { error: { code: "INTERNAL", message: "replay failed" }, response: { status: 500 } };
			},
		};
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await screen.findByRole("button", { name: "Try again" });
		expect(Object.values(useUnsettledMoveHereStore.getState().moves)).toEqual([expect.objectContaining({ importUnsettled: true, projectId: "app" })]);
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(imports).toBe(2));
		await screen.findByRole("button", { name: "Try again" });
		expect(cloud.restartSessionAgent).not.toHaveBeenCalled();
		expect(cloud.deleteSession).not.toHaveBeenCalled();
		expect(Object.values(useUnsettledMoveHereStore.getState().moves)).toEqual([expect.objectContaining({ importUnsettled: true })]);
	});

	it("tries an unanswered import again in the same project when the projects here changed since", async () => {
		const imports: PostReply[] = [
			() => {
				daemon.localProjects = [{ id: "another" }];
				return { error: { code: "INTERNAL", message: "lost" }, response: { status: 500 } } as Reply;
			},
			{ data: { session: { id: "local-9" } } },
		];
		daemon.posts["/api/v1/sessions/move/import"] = () => {
			const reply = imports.shift()!;
			return typeof reply === "function" ? reply() : reply;
		};
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await user.click(await screen.findByRole("button", { name: "Try again" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(daemon.postCalls.map((call) => call.path)).toEqual(["/api/v1/sessions/move/import", "/api/v1/sessions/move/import"]);
	});

	it("saves the import as unsettled before it sends it", async () => {
		const savedWhenSent: unknown[] = [];
		daemon.posts = {
			"/api/v1/sessions/move/import": () => {
				savedWhenSent.push(...Object.values(useUnsettledMoveHereStore.getState().moves));
				return { data: { session: { id: "local-9" } } };
			},
		};
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(savedWhenSent).toEqual([expect.objectContaining({ projectId: "app", importUnsettled: true })]);
		// A definitive answer settles it.
		expect(useUnsettledMoveHereStore.getState().moves).toEqual({});
	});

	it("keeps Cloud's agent stopped after a crash mid-import, when Cloud's next export fails", async () => {
		// The renderer went away after sending the import: the saved move names the
		// project but, as an older build saved it, no uncertainty flag.
		useUnsettledMoveHereStore.getState().set("org-1:cloud-1", { moveId: "m-earlier", projectId: "app" });
		cloud.exportSessionMove.mockRejectedValue(new CloudCpError("bad gateway", { status: 502, code: "WORKER_REQUEST_FAILED" }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await screen.findByRole("button", { name: "Try again" });
		expect(cloud.restartSessionAgent).not.toHaveBeenCalled();
		expect(daemon.postCalls.filter((call) => call.path === "/api/v1/sessions/move/import")).toHaveLength(0);
		expect(Object.values(useUnsettledMoveHereStore.getState().moves)).toEqual([expect.objectContaining({ moveId: "m-earlier", projectId: "app" })]);
	});

	it("waits on the export an earlier attempt left running, under its moveId", async () => {
		useUnsettledMoveHereStore.getState().set("org-1:cloud-1", { moveId: "m-earlier", exportMoveId: "exp-1" });
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(cloud.exportSessionMove).toHaveBeenCalledWith("org-1", "cloud-1", expect.objectContaining({ moveId: "exp-1" }));
		expect(daemon.postCalls.find((call) => call.path === "/api/v1/sessions/move/import")?.body).toMatchObject({ moveId: "m-earlier" });
		expect(useUnsettledMoveHereStore.getState().moves).toEqual({});
	});

	it("says plainly that the session's Cloud worker is too old to move, before and on export", async () => {
		cloud.previewSessionMove.mockRejectedValue(new CloudCpError("worker too old (CP text)", { status: 409, code: "MOVE_WORKER_TOO_OLD" }));
		const first = renderHere();
		expect(await screen.findByText("This session's cloud worker is too old to move it. Restart the session to update it, then move it.")).toBeTruthy();
		first.unmount();

		cloud.previewSessionMove.mockResolvedValue({ branch: "feat/login", changes: [] });
		cloud.exportSessionMove.mockRejectedValue(new CloudCpError("worker too old (CP text)", { status: 409, code: "MOVE_WORKER_TOO_OLD" }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("This session's cloud worker is too old to move it. Restart the session to update it, then move it.")).toBeTruthy();
		expect(screen.queryByText("worker too old (CP text)")).toBeNull();
	});

	it("says the Cloud agent did not stop, with nothing pushed, and offers Try again", async () => {
		cloud.exportSessionMove.mockRejectedValueOnce(new CloudCpError("agent did not stop (CP text)", { status: 409, code: "MOVE_AGENT_STILL_RUNNING" }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText(
			"Orchestrator Cloud could not confirm the agent had stopped: some of its processes were still running, so nothing was committed or pushed. Try again.",
		)).toBeTruthy();
		expect(screen.queryByText("agent did not stop (CP text)")).toBeNull();
		expect(daemon.postCalls.filter((call) => call.path === "/api/v1/sessions/move/import")).toHaveLength(0);
		expect(cloud.deleteSession).not.toHaveBeenCalled();
		// Trying again is safe: it moves.
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
	});

	it("says messages are still queued on Cloud, with nothing moved, and offers Try again once they are handled", async () => {
		cloud.exportSessionMove.mockRejectedValueOnce(new CloudCpError("turns queued (CP text)", { status: 409, code: "MOVE_TURNS_QUEUED" }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText(
			"Messages are still queued for this session in the cloud. Let them run or remove them, then move it.",
		)).toBeTruthy();
		expect(screen.queryByText("turns queued (CP text)")).toBeNull();
		// Refused before anything stopped: the session is as it was, and no restart is asked.
		expect(screen.getByText("Nothing moved. The session stays in the cloud as it was.")).toBeTruthy();
		expect(cloud.restartSessionAgent).not.toHaveBeenCalled();
		expect(daemon.postCalls.filter((call) => call.path === "/api/v1/sessions/move/import")).toHaveLength(0);
		expect(cloud.deleteSession).not.toHaveBeenCalled();
		// Once the queued messages ran or were removed, trying again moves it.
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
	});

	it("says a switch is in progress, in the app's words, without restarting the Cloud agent mid-switch", async () => {
		cloud.exportSessionMove.mockRejectedValueOnce(new CloudCpError("switch in progress (CP text)", { status: 409, code: "INTERFACE_TRANSITION_IN_PROGRESS" }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("A switch is in progress for this session. Try again when it finishes.")).toBeTruthy();
		expect(screen.queryByText("switch in progress (CP text)")).toBeNull();
		expect(screen.getByText("Nothing moved. The session stays in the cloud as it was.")).toBeTruthy();
		expect(cloud.restartSessionAgent).not.toHaveBeenCalled();
		expect(daemon.postCalls.filter((call) => call.path === "/api/v1/sessions/move/import")).toHaveLength(0);
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
	});

	it("says the move is still running when Cloud will not restart its agent, and Try again finishes that move", async () => {
		// The export's answer is lost, and the restart is refused: the export runs after all.
		cloud.exportSessionMove.mockRejectedValueOnce(new CloudCpError("fetch failed", { status: 0 }));
		cloud.restartSessionAgent.mockRejectedValueOnce(new CloudCpError("move in progress (CP text)", { status: 409, code: "MOVE_IN_PROGRESS" }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText(
			"This session is moving to another computer right now. Restart its agent once the move has finished or failed.",
		)).toBeTruthy();
		expect(screen.queryByText("move in progress (CP text)")).toBeNull();
		// Not the line that says to restart it from the session now.
		expect(screen.queryByText("The session stays in the cloud, but its agent is stopped. Restart it from the session.")).toBeNull();
		expect(cloud.deleteSession).not.toHaveBeenCalled();
		// Asked again, Cloud answers with the move that holds the session.
		cloud.exportSessionMove.mockResolvedValueOnce({ ...(await cloud.exportSessionMove.getMockImplementation()?.()), moveId: "exp-1" });
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(cloud.restartSessionAgent).toHaveBeenCalledTimes(1);
		expect(cloud.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1", { moveId: "exp-1" });
	});

	it("keeps the Cloud session when it was used again after the move, and says so", async () => {
		useUnfinishedMoveStore.setState({ moves: [] });
		cloud.exportSessionMove.mockResolvedValue({ ...(await cloud.exportSessionMove.getMockImplementation()?.()), moveId: "exp-1" });
		cloud.deleteSession.mockRejectedValue(new CloudCpError("The session was used after the move.", { status: 409, code: "MOVE_COPY_IN_USE" }));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(cloud.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1", { moveId: "exp-1" });
		expect(useUiStore.getState().globalToast?.body).toContain("The Cloud session was used again after the move, so Orchestrator kept it.");
		expect(useUnfinishedMoveStore.getState().moves.filter((move) => move.kind === "delete-cloud")).toEqual([]);
	});

	it("says Cloud could not save the conversation, keeping its session and restarting the agent", async () => {
		cloud.exportSessionMove.mockRejectedValue(new CloudCpError("The session's branch was pushed, but its latest conversation could not be saved to AO Cloud, so the move stopped. Try again.", {
			status: 409, code: "MOVE_TRANSCRIPT_NOT_CAPTURED",
		}));
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText("Orchestrator Cloud could not save the session's latest conversation, so nothing moved here. The Cloud session is kept and its agent is running again.")).toBeTruthy();
		expect(screen.getByText(/^feat\/login may already be pushed to GitHub/)).toBeTruthy();
		expect(cloud.restartSessionAgent).toHaveBeenCalledTimes(1);
		expect(cloud.deleteSession).not.toHaveBeenCalled();
	});

	it("keeps the Cloud session when its export leaves out the conversation the preview listed", async () => {
		cloud.exportSessionMove.mockResolvedValue({
			manifest: { sourceSessionId: "cloud-1", sourceLabel: "AO Cloud", repoKey: "github.com/acme/app", branch: "feat/login", tip, wip: true, harness: "claude-code" },
			handoffNote: "moved",
		});
		renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(cloud.deleteSession).not.toHaveBeenCalled();
		expect(useUiStore.getState().globalToast?.body).toContain("The Cloud session is kept");
	});

	it("finishes a move here after a relaunch under the same id, though its session now holds the branch", async () => {
		daemon.posts = { "/api/v1/sessions/move/import": () => { throw new Error("fetch failed"); } };
		const first = renderHere();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Move to this computer" }));
		expect(await screen.findByText(/may already be starting here/)).toBeTruthy();
		const firstImport = daemon.postCalls.find((call) => call.path === "/api/v1/sessions/move/import")?.body as { moveId: string; projectId: string };
		first.unmount();

		// The session the first import started holds the branch here now.
		daemon.targets = { data: { targets: [{ ...local, refusal: { code: "MOVE_BRANCH_CHECKED_OUT", message: "feat/login is checked out here by Fix login." } }] } };
		daemon.posts = { "/api/v1/sessions/move/import": { data: { session: { id: "local-9" } } } };
		daemon.postCalls = [];
		renderHere();
		expect(await screen.findByText("An earlier move may already have started this session on this computer. Moving finishes that move.")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Move to this computer" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("app", "local-9"));
		expect(daemon.postCalls[0]?.body).toMatchObject({ moveId: firstImport.moveId, projectId: firstImport.projectId });
		expect(cloud.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1");
		expect(useUnsettledMoveHereStore.getState().moves).toEqual({});
	});
});

it("offers to sign in when signed out of Orchestrator Cloud, from the footer and without a Move", async () => {
	cloud.signedIn = false;
	renderDialog();
	expect(await screen.findByText("Sign in to Orchestrator Cloud to move this session.")).toBeTruthy();
	expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Move to cloud" })).toBeNull();
});

it("offers no sign-in to someone signed in whose organization could not be read", async () => {
	cloud.orgId = null;
	renderDialog();
	expect(await screen.findByText("Orchestrator Cloud didn't answer. Try again in a moment.")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
});
