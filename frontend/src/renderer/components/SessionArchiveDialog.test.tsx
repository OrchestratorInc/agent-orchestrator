import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { aoBridge } from "../lib/bridge";
import type { WorkspaceSession } from "../types/workspace";
import { SessionArchiveDialog } from "./SessionArchiveDialog";

vi.mock("../hooks/useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: "https://cp.test" } }) }));

function withQueries(ui: ReactNode) {
	return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>;
}

const cloudSession = {
	id: "session-1",
	workspaceId: "project-1",
	workspaceName: "Project",
	title: "Cloud worker",
	provider: "claude-code",
	status: "working",
	updatedAt: "2026-10-01T00:00:00Z",
	prs: [],
	cloud: { orgId: "org-1" },
	outputType: "artifact",
	artifactFiles: [{ kind: "html", name: "report.html", path: "report.html", size: 1, updatedAt: "2026-10-01T00:00:00Z" }],
} as WorkspaceSession;

test("offers to delete a cloud session's artifacts", async () => {
	const onConfirm = vi.fn();
	render(withQueries(<SessionArchiveDialog open onOpenChange={vi.fn()} onConfirm={onConfirm} session={cloudSession} trigger={<span />} />));

	const dialog = screen.getByRole("dialog", { name: "Are you sure you want to archive this session?" });
	await userEvent.click(within(dialog).getByRole("checkbox", { name: "Also delete 1 artifact" }));
	await userEvent.click(within(dialog).getByRole("button", { name: "Confirm, archive session" }));

	expect(onConfirm).toHaveBeenCalledWith({ deleteArtifacts: true });
});

test("says how many of the artifacts are published, since their links stop working with them", () => {
	const local = {
		...cloudSession,
		cloud: undefined,
		artifactFiles: [
			{ kind: "markdown", name: "a.md", path: "a.md", size: 1, updatedAt: "2026-10-01T00:00:00Z", shareUrl: "https://l/a" },
			{ kind: "markdown", name: "b.md", path: "b.md", size: 1, updatedAt: "2026-10-01T00:00:00Z" },
		],
	} as WorkspaceSession;
	render(<SessionArchiveDialog open onOpenChange={vi.fn()} onConfirm={vi.fn()} session={local} trigger={<span />} />);

	const dialog = screen.getByRole("dialog", { name: "Are you sure you want to archive this session?" });
	expect(within(dialog).getByRole("checkbox", { name: "Also delete 2 artifacts" })).toBeTruthy();
	expect(within(dialog).getByText(/1 public link will stop working\./)).toBeTruthy();
});

test("looks a cloud session's links up on this computer, since its file list does not say which are published", async () => {
	const inspect = vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ name: "report.html", unsupported: false, fingerprint: "f", shareId: "share-1" });
	render(withQueries(<SessionArchiveDialog open onOpenChange={vi.fn()} onConfirm={vi.fn()} session={cloudSession} trigger={<span />} />));

	expect(await screen.findByText(/public link will stop working/)).toBeInTheDocument();
	expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ source: "cloud", orgId: "org-1", sessionId: "session-1", path: "report.html", baseUrl: "https://cp.test" }), { linkOnly: true });
	inspect.mockRestore();
});

test.each([
	{ daemon: "deletes the whole folder", keepsOtherFiles: false, links: /2 public links will stop working\./ },
	{ daemon: "keeps the files it does not count", keepsOtherFiles: true, links: /1 public link will stop working\./ },
])("counts artifacts as the lists show them, and warns of their other files only when the daemon $daemon", ({ keepsOtherFiles, links }) => {
	const file = (path: string, registered = false, shareUrl?: string) => ({ kind: "generic", name: path.split("/").pop(), path, size: 1, updatedAt: "2026-10-01T00:00:00Z", ...(registered ? { registered: true } : {}), ...(shareUrl ? { shareUrl } : {}) });
	const local = {
		...cloudSession,
		cloud: undefined,
		...(keepsOtherFiles ? { artifactDeleteKeepsOtherFiles: true } : {}),
		// One registered page, the images it uses, and an icon bundle of two files.
		artifactFiles: [file("report.html", true, "https://l/report"), file("img/a.png", false, "https://l/a"), file("img/b.png"), file("App.icon/icon.json", true), file("App.icon/Assets/a.png", true)],
	} as WorkspaceSession;
	render(<SessionArchiveDialog open onOpenChange={vi.fn()} onConfirm={vi.fn()} session={local} trigger={<span />} />);

	expect(screen.getByRole("checkbox", { name: "Also delete 2 artifacts" })).toBeInTheDocument();
	expect(screen.queryByText(/Other files in their folder go too\./) !== null).toBe(!keepsOtherFiles);
	expect(screen.getByText(links)).toBeInTheDocument();
});

test("clears the opt-in when a refresh replaces a file it covered", async () => {
	const onConfirm = vi.fn();
	const listed = (deleteToken: string, updatedAt: string) => ({
		...cloudSession,
		cloud: undefined,
		artifactDeleteKeepsOtherFiles: true,
		artifactFiles: [{ kind: "html", name: "report.html", path: "report.html", size: 1, updatedAt, id: "art-1", deleteToken, registered: true }],
	}) as WorkspaceSession;
	const dialog = (session: WorkspaceSession) => <SessionArchiveDialog open onOpenChange={vi.fn()} onConfirm={onConfirm} session={session} trigger={<span />} />;
	const { rerender } = render(dialog(listed("counted", "2026-10-01T00:00:00Z")));
	const checkbox = () => screen.getByRole("checkbox", { name: "Also delete 1 artifact" });
	await userEvent.click(checkbox());
	rerender(dialog(listed("counted", "2026-10-01T00:00:01Z")));
	expect(checkbox()).toBeChecked();

	rerender(dialog(listed("replaced", "2026-10-01T00:00:02Z")));
	expect(checkbox()).not.toBeChecked();
	await userEvent.click(screen.getByRole("button", { name: "Confirm, archive session" }));

	expect(onConfirm).toHaveBeenCalledWith({ deleteArtifacts: false });
});

test("asks what happens to the live sessions it started: they move up unless archived too", async () => {
	const session = (id: string, extra: Partial<WorkspaceSession> = {}) =>
		({ ...cloudSession, cloud: undefined, artifactFiles: [], id, title: id, ...extra }) as WorkspaceSession;
	const client = new QueryClient();
	client.setQueryData(["workspaces"], [{
		id: "project-1", name: "Project", path: "/p", kind: "single_repo",
		sessions: [
			session("orchestrator"),
			session("lead", { parentSessionId: "orchestrator" }),
			session("w1", { parentSessionId: "lead" }),
			session("w1a", { parentSessionId: "w1" }),
			session("done", { parentSessionId: "lead", isTerminated: true }),
			// Live, under the archived child.
			session("late", { parentSessionId: "done" }),
			// Another project's: the daemon leaves it alone, so it is not counted.
			session("elsewhere", { parentSessionId: "lead", workspaceId: "project-2" }),
		],
	}]);
	const lead = session("lead", { parentSessionId: "orchestrator" });
	const onConfirm = vi.fn();
	const { rerender } = render(
		<QueryClientProvider client={client}><SessionArchiveDialog open onOpenChange={vi.fn()} onConfirm={onConfirm} session={lead} trigger={<span />} /></QueryClientProvider>,
	);

	const dialog = screen.getByRole("dialog", { name: "Are you sure you want to archive this session?" });
	expect(within(dialog).getByText("Otherwise they move up under orchestrator.")).toBeInTheDocument();
	await userEvent.click(within(dialog).getByRole("button", { name: "Confirm, archive session" }));
	expect(onConfirm).toHaveBeenLastCalledWith({ deleteArtifacts: false, children: "reparent" });

	rerender(<QueryClientProvider client={client}><SessionArchiveDialog open={false} onOpenChange={vi.fn()} onConfirm={onConfirm} session={lead} trigger={<span />} /></QueryClientProvider>);
	rerender(<QueryClientProvider client={client}><SessionArchiveDialog open onOpenChange={vi.fn()} onConfirm={onConfirm} session={lead} trigger={<span />} /></QueryClientProvider>);
	// Three live descendants, one of them under the archived child, which is not counted.
	await userEvent.click(screen.getByRole("checkbox", { name: "Also archive the sessions it started (3)" }));
	await userEvent.click(screen.getByRole("button", { name: "Confirm, archive session" }));
	expect(onConfirm).toHaveBeenLastCalledWith({ deleteArtifacts: false, children: "archive" });
});

test("keeps a session's children under it when it has no parent to move them to", () => {
	const session = (id: string, extra: Partial<WorkspaceSession> = {}) =>
		({ ...cloudSession, cloud: undefined, artifactFiles: [], id, title: id, ...extra }) as WorkspaceSession;
	const client = new QueryClient();
	client.setQueryData(["workspaces"], [{ id: "project-1", name: "Project", path: "/p", kind: "single_repo", sessions: [session("root"), session("child", { parentSessionId: "root" })] }]);
	render(<QueryClientProvider client={client}><SessionArchiveDialog open onOpenChange={vi.fn()} onConfirm={vi.fn()} session={session("root")} trigger={<span />} /></QueryClientProvider>);
	expect(screen.getByText("Otherwise they stay under it.")).toBeInTheDocument();

	// A session that arrives while the confirm is open is counted.
	act(() => client.setQueryData(["workspaces"], [{ id: "project-1", name: "Project", path: "/p", kind: "single_repo", sessions: [session("root"), session("child", { parentSessionId: "root" }), session("newer", { parentSessionId: "root" })] }]));
	expect(screen.getByRole("checkbox", { name: "Also archive the sessions it started (2)" })).toBeInTheDocument();
});
