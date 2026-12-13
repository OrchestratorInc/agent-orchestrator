// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import type { FileAnnotationModel } from "./WorkspaceDiffView";
import { CloudFileContentPane, CloudWorkspaceDiff } from "./CloudWorkspaceDiff";

const { explorerProps, contentProps, client } = vi.hoisted(() => ({ explorerProps: vi.fn(), contentProps: vi.fn(), client: { resumeSession: vi.fn() } }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ baseUrl: "https://cloud.test", client, ready: true }) }));
vi.mock("./cloud-workspace/CloudWorkspaceExplorer", () => ({ CloudWorkspaceExplorer: (props: { onOpenFile?: (path: string, options: unknown) => void }) => { explorerProps(props); return <button onClick={() => props.onOpenFile?.("src/App.tsx", { scope: "committed", commitSha: "abc", mode: "diff", editing: true })}>open cloud file</button>; } }));
vi.mock("./cloud-workspace/CloudFileContentPane", () => ({ CloudFileContentPane: (props: unknown) => { contentProps(props); return <div>cloud content</div>; } }));

const session: WorkspaceSession = { branch: "ao/cloud", cloud: { orgId: "org-1", sandboxProvider: "coder" }, id: "session-1", prs: [], provider: "codex", status: "working", title: "Cloud", updatedAt: "2026-09-20T00:00:00Z", workspaceId: "workspace-1", workspaceName: "Cloud workspace" };
const annotation: FileAnnotationModel = { targets: [], status: "idle", error: "", begin: vi.fn(), draftFor: () => "", statusFor: () => "idle", setDraft: vi.fn(), cancel: vi.fn(), submit: vi.fn() };

describe("Cloud workspace compatibility exports", () => {
	it("delegates review and preserves file-open options", async () => {
		const onOpenFile = vi.fn();
		render(<CloudWorkspaceDiff annotation={annotation} onOpenFile={onOpenFile} session={session} split />);
		await userEvent.click(screen.getByRole("button", { name: "open cloud file" }));
		expect(onOpenFile).toHaveBeenCalledWith("src/App.tsx", { scope: "committed", commitSha: "abc", mode: "diff", editing: true });
		expect(explorerProps).toHaveBeenCalledWith(expect.objectContaining({ annotation, session, split: true }));
	});

	it("passes scoped view and edit state to the Cloud content pane", () => {
		const { container } = render(<CloudFileContentPane annotation={annotation} commitSha="abc" initialEditing initialMode="rendered" initialRequestKey={4} path="README.md" scope="committed" session={session} split />);
		expect(screen.getByText("cloud content")).toBeInTheDocument();
		expect(container.querySelector(".overflow-y-auto")).toContainElement(screen.getByText("cloud content"));
		expect(contentProps).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: "https://cloud.test", client, orgId: "org-1", sessionId: "session-1", path: "README.md", scope: "committed", commitSha: "abc", initialEditing: true, initialMode: "rendered", initialRequestKey: 4, split: true }));
	});

	// A sibling repository's file is opened as ../<repository>/<path> and shown
	// with its repository-relative path, which would not name it in the chat.
	it("offers Add to chat in the main repository's diffs only", () => {
		render(<CloudFileContentPane annotation={annotation} path="README.md" session={session} />);
		expect(contentProps).toHaveBeenLastCalledWith(expect.objectContaining({ path: "README.md", chatReferences: true }));
		render(<CloudFileContentPane annotation={annotation} path="../api/README.md" session={session} />);
		expect(contentProps).toHaveBeenLastCalledWith(expect.objectContaining({ path: "README.md", chatReferences: false }));
	});

	it("wakes a paused session once for a shown file it has not read, with Retry when that fails", async () => {
		client.resumeSession.mockReset().mockRejectedValueOnce(new Error("Could not wake")).mockResolvedValue({});
		const paused: WorkspaceSession = { ...session, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } };
		render(<CloudFileContentPane annotation={annotation} path="README.md" session={paused} />);
		act(() => { contentProps.mock.lastCall?.[0].onNeedsData(); contentProps.mock.lastCall?.[0].onNeedsData(); });
		expect(client.resumeSession).toHaveBeenCalledTimes(1);
		expect(client.resumeSession).toHaveBeenCalledWith("org-1", "session-1");
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not wake");
		expect(screen.getByText("cloud content")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(client.resumeSession).toHaveBeenCalledTimes(2);
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
		expect(screen.getByText("cloud content")).toBeInTheDocument();
	});

	it("drops a refused file wake once the session wakes another way", async () => {
		client.resumeSession.mockReset().mockRejectedValueOnce(new Error("Could not wake")).mockResolvedValue({});
		const paused: WorkspaceSession = { ...session, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } };
		const view = render(<CloudFileContentPane annotation={annotation} path="README.md" session={paused} />);
		act(() => contentProps.mock.lastCall?.[0].onNeedsData());
		expect(await screen.findByText("Could not wake")).toBeInTheDocument();
		view.rerender(<CloudFileContentPane annotation={annotation} path="README.md" session={{ ...paused, runtimeConnected: true, cloud: { ...paused.cloud!, desiredState: "running", observedState: "running" } }} />);
		expect(screen.queryByText("Could not wake")).not.toBeInTheDocument();
		expect(screen.getByText("cloud content")).toBeInTheDocument();
		view.rerender(<CloudFileContentPane annotation={annotation} path="README.md" session={paused} />);
		expect(screen.queryByText("Could not wake")).not.toBeInTheDocument();
		expect(screen.getByText("cloud content")).toBeInTheDocument();
	});

	it("ignores a wake refused after the session left the pause, and wakes again in the next pause", async () => {
		let refuse: (error: unknown) => void = () => {};
		client.resumeSession.mockReset().mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; })).mockResolvedValue({});
		const paused: WorkspaceSession = { ...session, runtimeConnected: false, cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } };
		const running: WorkspaceSession = { ...paused, runtimeConnected: true, cloud: { ...paused.cloud!, desiredState: "running", observedState: "running" } };
		const view = render(<CloudFileContentPane annotation={annotation} path="README.md" session={paused} />);
		act(() => contentProps.mock.lastCall?.[0].onNeedsData());
		view.rerender(<CloudFileContentPane annotation={annotation} path="README.md" session={running} />);
		await act(async () => { refuse(new Error("Late refusal")); await Promise.resolve(); });
		view.rerender(<CloudFileContentPane annotation={annotation} path="README.md" session={paused} />);
		expect(screen.queryByText("Late refusal")).not.toBeInTheDocument();
		expect(screen.getByText("cloud content")).toBeInTheDocument();
		await act(async () => { contentProps.mock.lastCall?.[0].onNeedsData(); await Promise.resolve(); });
		expect(client.resumeSession).toHaveBeenCalledTimes(2);
	});

	it("keeps the dirty-state callback stable across parent renders", () => {
		const onDirtyChange = vi.fn();
		const { rerender } = render(<CloudFileContentPane annotation={annotation} onDirtyChange={onDirtyChange} path="README.md" session={session} />);
		const firstCallback = contentProps.mock.lastCall?.[0].onDirtyChange;
		rerender(<CloudFileContentPane annotation={annotation} onDirtyChange={onDirtyChange} path="README.md" session={session} />);
		const secondCallback = contentProps.mock.lastCall?.[0].onDirtyChange;
		expect(secondCallback).toBe(firstCallback);
	});
});
