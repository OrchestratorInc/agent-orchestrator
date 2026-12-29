import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCloudAccountSwitchReset } from "../hooks/useCloudAccountSwitchReset";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { readOpenedArtifacts } from "../lib/opened-artifacts";
import { useArtifactsViewStore } from "../stores/artifacts-view-store";
import { useUiStore } from "../stores/ui-store";
import { LinkedArtifactPreview } from "./LinkedArtifactPreview";
import { TooltipProvider } from "./ui/tooltip";

const mocks = vi.hoisted(() => {
	const calls: string[] = [];
	const answers: Record<string, (...args: string[]) => unknown> = {};
	// Every request the preview could make is recorded, resuming and restoring included.
	const client = new Proxy({}, {
		get: (_target, method) => (...args: string[]) => {
			calls.push(String(method));
			return Promise.resolve().then(() => (answers[String(method)] ?? (() => { throw new Error(`unexpected ${String(method)}`); }))(...args));
		},
	});
	return { calls, answers, client, where: { userId: "user-a", pathname: "/projects/p/sessions/asking" }, listeners: new Set<() => void>(), navigate: vi.fn() };
});
// The account and page are read through these, so a change reaches a memoized component as it does in the app.
const useWhere = () => useSyncExternalStore((listener) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); }, () => mocks.where);
const move = (change: Partial<typeof mocks.where>) => act(async () => { mocks.where = { ...mocks.where, ...change }; for (const listener of mocks.listeners) listener(); });
vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => mocks.navigate,
	useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) => select({ location: { pathname: useWhere().pathname } }),
}));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: true, loading: false, baseUrl: "https://cp.test", userId: useWhere().userId }) }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org" }, ready: true, isLoading: false }) }));
vi.mock("../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => useWhere().userId }));
vi.mock("./ShareArtifactPopover", () => ({ ShareArtifactButton: () => null, useArtifactShareFile: () => undefined, useShareAvailable: () => false }));
vi.mock("./ArtifactActionsMenu", () => ({ ArtifactActionsMenu: () => null }));
vi.mock("./CloudArtifactFrame", () => ({ CloudArtifactFrame: ({ title, url }: { title: string; url: string }) => <div data-testid="cloud-frame" title={title}>{url}</div> }));

const PATH = "reports/replay one.html";
const file = { id: "f1", path: PATH, name: "replay one.html", kind: "html", contentType: "text/html", size: 9, sha256: "a", updatedAt: "2026-12-01T00:00:00Z", registered: true };
const session = (artifactFiles: unknown[] = [file]) => ({ session: { id: "paused", orgId: "org", projectId: "p", displayName: "Billing export", kind: "worker", isTerminated: false, status: "idle", createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z", artifactFiles } });
const denied = () => { throw new CloudCpError("not found", { status: 404 }); };

function Shell() {
	useCloudAccountSwitchReset({ userId: useWhere().userId, ready: true, queryClient: client, onLocalPage: false, leavePage: () => undefined });
	return <><a href="#link">Replay</a><textarea aria-label="Draft" /><LinkedArtifactPreview /></>;
}
let client: QueryClient;
const tree = () => <QueryClientProvider client={client}><TooltipProvider><Shell /></TooltipProvider></QueryClientProvider>;
const follow = (path = PATH) => act(async () => useArtifactsViewStore.getState().openLinkedArtifact({ projectId: "p", sessionId: "paused", path }));

describe("LinkedArtifactPreview", () => {
	beforeEach(() => {
		client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
		mocks.calls.length = 0;
		mocks.where = { userId: "user-a", pathname: "/projects/p/sessions/asking" };
		mocks.navigate.mockReset();
		for (const key of Object.keys(mocks.answers)) delete mocks.answers[key];
		Object.assign(mocks.answers, {
			getSession: () => session(),
			listProjects: () => ({ items: [{ id: "p", orgId: "org", displayName: "Billing" }], page: { hasMore: false } }),
			createSessionArtifactAccess: () => ({ filesPrefix: `/files/${mocks.where.userId}/`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
		});
		useArtifactsViewStore.setState({ linkedArtifact: null });
		useUiStore.setState({ workspaceFileOpenRequest: null });
		localStorage.clear();
	});

	it("shows the exact stored file with its comments, asking only for the session and file access", async () => {
		render(tree());
		screen.getByRole("link", { name: "Replay" }).focus();
		await userEvent.type(screen.getByLabelText("Draft"), "half a thought");
		screen.getByRole("link", { name: "Replay" }).focus();
		await follow();
		expect(await screen.findByTestId("cloud-frame")).toHaveTextContent("https://cp.test/files/user-a/reports/replay%20one.html?v=");
		const dialog = screen.getByRole("dialog", { name: "replay one.html" });
		expect(within(dialog).getByText("Billing · Billing export")).toBeInTheDocument();
		expect(within(dialog).getByRole("button", { name: /comment/i })).toBeInTheDocument();
		expect(new Set(mocks.calls)).toEqual(new Set(["getSession", "listProjects", "createSessionArtifactAccess"]));
		expect(readOpenedArtifacts().size).toBe(1);
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(screen.getByRole("link", { name: "Replay" })).toHaveFocus();
		expect(screen.getByLabelText("Draft")).toHaveValue("half a thought");
		expect(mocks.navigate).not.toHaveBeenCalled();
	});

	it("opens the session only when asked to", async () => {
		render(tree());
		await follow();
		await screen.findByTestId("cloud-frame");
		await userEvent.click(screen.getByRole("button", { name: "Open in session" }));
		expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "p", sessionId: "paused" }, state: { linkedSession: { projectId: "p", sessionId: "paused", scope: "cloud" } } });
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "paused", path: PATH, source: "artifact" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("says a file is missing without opening its session or asking for file access", async () => {
		render(tree());
		await follow("reports/gone.html");
		expect(await screen.findByText(/^gone\.html isn't in this session's artifacts yet/)).toBeInTheDocument();
		expect(mocks.calls).not.toContain("createSessionArtifactAccess");
		expect(new Set(mocks.calls)).toEqual(new Set(["getSession", "listProjects"]));
		expect(mocks.navigate).not.toHaveBeenCalled();
	});

	it("says when the person has no access, and reads no file", async () => {
		mocks.answers.getSession = denied;
		render(tree());
		await follow();
		expect(await screen.findByText("You don't have access to this session")).toBeInTheDocument();
		expect(mocks.calls).not.toContain("createSessionArtifactAccess");
		expect(screen.queryByRole("button", { name: "Open in session" })).toBeNull();
	});

	it("offers Retry when the session, then its file access, cannot be read", async () => {
		const down = () => { throw new CloudCpError("down", { status: 503 }); };
		const { getSession, createSessionArtifactAccess } = mocks.answers;
		Object.assign(mocks.answers, { getSession: down, createSessionArtifactAccess: down });
		render(tree());
		await follow();
		await screen.findByText(/Couldn’t load this session’s artifacts/);
		expect(mocks.calls.filter((call) => call === "getSession")).toHaveLength(2);
		mocks.answers.getSession = getSession!;
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await screen.findByRole("button", { name: "Open in session" });
		await screen.findByText(/Couldn’t load this session’s artifacts/);
		mocks.answers.createSessionArtifactAccess = createSessionArtifactAccess!;
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(await screen.findByTestId("cloud-frame")).toBeInTheDocument();
		expect(mocks.calls.filter((call) => /resume|restore|message/i.test(call))).toEqual([]);
	});

	it("keeps an open file through a lost connection, and drops it when access is lost", async () => {
		render(tree());
		await follow();
		await screen.findByTestId("cloud-frame");
		mocks.answers.getSession = () => { throw new CloudCpError("down", { status: 503 }); };
		await act(async () => { await client.refetchQueries({ queryKey: ["cloud-session"] }); });
		expect(screen.getByTestId("cloud-frame")).toBeInTheDocument();
		mocks.answers.getSession = denied;
		await act(async () => { await client.refetchQueries({ queryKey: ["cloud-session"] }); });
		expect(await screen.findByText("You don't have access to this session")).toBeInTheDocument();
		expect(screen.queryByTestId("cloud-frame")).toBeNull();
	});

	it("closes for another account at once, and gives it nothing the first account read", async () => {
		render(tree());
		await follow();
		await screen.findByTestId("cloud-frame");
		mocks.answers.getSession = denied;
		await move({ userId: "user-b" });
		expect(screen.queryByRole("dialog")).toBeNull();
		await waitFor(() => expect(useArtifactsViewStore.getState().linkedArtifact).toBeNull());
		expect(client.getQueriesData({ queryKey: ["cloud-artifact-access"] }).filter(([, data]) => data !== undefined)).toEqual([]);
		await follow();
		expect(await screen.findByText("You don't have access to this session")).toBeInTheDocument();
		expect(screen.queryByTestId("cloud-frame")).toBeNull();
	});

	it("ignores an answer that arrives after the account changed", async () => {
		let answer!: (value: unknown) => void;
		mocks.answers.getSession = () => new Promise((resolve) => { answer = resolve; });
		render(tree());
		await follow();
		await waitFor(() => expect(mocks.calls).toContain("getSession"));
		await move({ userId: "user-b" });
		await act(async () => answer(session()));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(mocks.calls).not.toContain("createSessionArtifactAccess");
	});

	it("closes when the page under it changes", async () => {
		render(tree());
		await follow();
		await screen.findByTestId("cloud-frame");
		await move({ pathname: "/" });
		await waitFor(() => expect(useArtifactsViewStore.getState().linkedArtifact).toBeNull());
	});
});
