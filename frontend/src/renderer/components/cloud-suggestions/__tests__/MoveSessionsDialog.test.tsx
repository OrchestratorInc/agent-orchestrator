import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MoveError, type MoveResult } from "../../../lib/move-session";
import type { WorkspaceSession } from "../../../types/workspace";

const capture = vi.hoisted(() => vi.fn(async (_event: string, _properties?: Record<string, unknown>) => true));
vi.mock("../../../lib/navigate-to-session", () => ({ useNavigateToSession: () => () => undefined }));
vi.mock("../../../lib/telemetry", async (importOriginal) => ({ ...(await importOriginal<object>()), captureRendererEvent: capture }));
vi.mock("../../../lib/cloud-suggestions/daemon", async (importOriginal) => ({ ...(await importOriginal<object>()), reportRequestOutcome: vi.fn(async () => undefined) }));

// Each session's move is scripted: what its checks find and how its move ends.
type Script = {
	unavailable?: string; access?: "sign_in" | "github"; completeError?: boolean; changes?: number; untracked?: boolean; withheld?: number; outcome: "moved" | "failed"; newProject?: boolean;
	/** Moves until it is cancelled ("cancelled"), or finishes although a cancel came ("too-late"). */
	cancel?: "cancelled" | "too-late" | "unsupported";
};
const scripts = vi.hoisted(() => new Map<string, Script>());
const started = vi.hoisted(() => [] as string[]);
// The Cloud project each start was told to move into ("" for none: it creates one when Cloud has none).
const startedInto = vi.hoisted(() => [] as string[]);
vi.mock("../../../hooks/useSessionMove", async (importOriginal) => ({
	...(await importOriginal<object>()),
	useSessionMove: (session: WorkspaceSession) => {
		const script = scripts.get(session.id) ?? { outcome: "moved" };
		const [result, setResult] = useState<MoveResult>();
		const [error, setError] = useState<Error>();
		const [moving, setMoving] = useState(false);
		const created = useRef<string>(undefined);
		const ending = useRef<() => void>(undefined);
		return {
			canCancel: script.cancel !== "unsupported",
			cancelTooLate: false,
			cancel: async () => {
				ending.current?.();
				const move = { kind: "cancel", sessionId: session.id, moveId: "m", orgId: "org", title: session.title, agentWasRunning: true };
				return script.cancel === "cancelled" ? { move, outcome: { agentStopped: false } } : undefined;
			},
			loading: false,
			unavailable: script.unavailable,
			access: script.access,
			target: script.unavailable ? undefined : { orgId: "org", projectId: "cp", harness: "claude-code" },
			changes: Array.from({ length: script.changes ?? 0 }, (_, i) => ({ path: `f${i}`, status: "modified", untracked: script.untracked })),
			withheld: Array.from({ length: script.withheld ?? 0 }, (_, i) => `.env${i}`),
			branch: `branch-${session.id}`,
			repo: "github.com/acme/api",
			repoName: "acme/api",
			accessRepos: ["acme/api"],
			project: script.newProject ? undefined : { id: "cp" },
			step: moving ? "export" : undefined,
			result,
			error,
			moving,
			createdProjectId: () => created.current,
			start: async (options: { projectId?: string } = {}) => {
				started.push(session.id);
				startedInto.push(options.projectId ?? "");
				setMoving(true);
				await (script.cancel ? new Promise<void>((resolve) => { ending.current = resolve; }) : Promise.resolve());
				setMoving(false);
				if (script.cancel === "cancelled") return undefined;
				// With no Cloud project for the repository, the move creates one unless told which to use.
				const projectId = script.newProject ? options.projectId ?? `created-by-${session.id}` : "cp";
				if (script.newProject && !options.projectId) created.current = projectId;
				if ((scripts.get(session.id) ?? script).outcome === "failed") {
					setError(new MoveError("push refused", "export", "MOVE_REMOTE_AHEAD", true));
					return undefined;
				}
				const moved = { projectId, sessionId: `cloud-${session.id}`, conversation: "transcript", ...(script.completeError ? { completeError: new Error("complete failed") } : {}) } as MoveResult;
				setError(undefined);
				setResult(moved);
				return moved;
			},
		};
	},
}));

const reports = vi.hoisted(() => [] as { state: string; code?: string; error?: string }[]);
vi.mock("../../../hooks/useCliMoves", async (importOriginal) => ({ ...(await importOriginal<object>()), useCliMoves: () => undefined, reportCliMove: async (_cli: unknown, status: (typeof reports)[number]) => void reports.push(status) }));
vi.mock("../../../hooks/useMoveSession", async (importOriginal) => ({ ...(await importOriginal<object>()), pauseIntake: async () => undefined }));

import { MoveSessionsDialog } from "../MoveSessionsDialog";
import { resetCloudSuggestionsStore, useCloudSuggestionsStore } from "../../../lib/cloud-suggestions/store";
import type { CloudSuggestion } from "../../../lib/cloud-suggestions/types";
import { useUiStore } from "../../../stores/ui-store";
import { renderWithApp, workerSession } from "./helpers";

const suggestion: CloudSuggestion = { ruleId: "plan_workers_strain", surface: "orchestrator_chat", priority: 50, subjectSessionId: "o1", targetSessionIds: ["w1", "w2", "w3"], workers: 3, reason: {} };
const sessions = [workerSession("w1"), workerSession("w2", { activity: { state: "active" } as WorkspaceSession["activity"] }), workerSession("w3")];

function open(ids = ["w1", "w2", "w3"]) {
	act(() => {
		useCloudSuggestionsStore.getState().markShown(suggestion, Date.now());
		useCloudSuggestionsStore.getState().publish({ visible: [suggestion], signals: {}, now: Date.now() });
		useCloudSuggestionsStore.getState().openBatchMove({ sessionIds: ids, suggestion, surface: "orchestrator_chat" });
	});
}

beforeEach(() => {
	window.localStorage.clear();
	resetCloudSuggestionsStore();
	scripts.clear();
	started.length = 0;
	startedInto.length = 0;
	reports.length = 0;
	capture.mockClear();
	useUiStore.setState({ globalToast: null } as never);
});

describe("moving several sessions", () => {
	it("lists each session with what it would push", () => {
		scripts.set("w1", { changes: 2, outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		expect(screen.getByRole("heading", { name: "Move 3 sessions to cloud" })).toBeInTheDocument();
		expect(screen.getByText("2 uncommitted files")).toBeInTheDocument();
		expect(screen.getByText("No uncommitted files · Working. Moving stops it first.")).toBeInTheDocument();
		expect(screen.getByText("branch-w3")).toBeInTheDocument();
		expect(screen.getByText(/with its uncommitted files as one commit/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Move to cloud" })).toBeEnabled();
	});

	it("warns about untracked and secret files the way the single move does", () => {
		scripts.set("w1", { changes: 1, untracked: true, withheld: 1, outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		expect(screen.getByText(/They are committed and pushed too, so check them for secrets/)).toBeInTheDocument();
		expect(screen.getByText(/Secret environment files such as .env are never pushed/)).toBeInTheDocument();
	});

	it("moves them one after another, closes, and records the suggestion accepted", async () => {
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w1", "w2", "w3"]);
		expect(capture).toHaveBeenCalledWith("ao.renderer.cloud_suggestion_accepted", expect.objectContaining({ rule: "plan_workers_strain", result: "moved" }));
		expect(useCloudSuggestionsStore.getState().history.open).toEqual({});
		expect(useCloudSuggestionsStore.getState().visible).toEqual([]);
	});

	it("cancels the running move and starts none of the rest", async () => {
		scripts.set("w2", { outcome: "moved", cancel: "cancelled" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(started).toEqual(["w1", "w2"]));
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(await screen.findByText("Move cancelled · billing: w2 stays on this computer, as it was.")).toBeInTheDocument();
		expect(started).toEqual(["w1", "w2"]);
		const status = (id: string) => document.querySelector(`[data-move-row="${id}"]`)?.getAttribute("data-move-status");
		expect(["w1", "w2", "w3"].map(status)).toEqual(["moved", "ready", "ready"]);
		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument();
	});

	it("lets a move too late to cancel finish, then stops", async () => {
		scripts.set("w1", { outcome: "moved", cancel: "too-late" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(await screen.findByText("Moved to cloud")).toBeInTheDocument();
		expect(started).toEqual(["w1"]);
	});

	it("hides Cancel while a session moves whose Orchestrator is too old to cancel", async () => {
		scripts.set("w1", { outcome: "moved", cancel: "unsupported" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(started).toEqual(["w1"]));
		expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
	});

	it("creates a repository's Cloud project once and moves the rest into it", async () => {
		for (const id of ["w1", "w2", "w3"]) scripts.set(id, { outcome: "moved", newProject: true });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w1", "w2", "w3"]);
		expect(startedInto).toEqual(["", "created-by-w1", "created-by-w1"]);
	});

	it("reuses a project the first move created even when that move failed later", async () => {
		scripts.set("w1", { outcome: "failed", newProject: true });
		scripts.set("w2", { outcome: "moved", newProject: true });
		scripts.set("w3", { outcome: "moved", newProject: true });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await screen.findByText(/2 of 3 moved/);
		expect(startedInto).toEqual(["", "created-by-w1", "created-by-w1"]);
	});

	it("disables the move while nothing can move", () => {
		for (const id of ["w1", "w2", "w3"]) scripts.set(id, { unavailable: "Claude Code isn't connected in Orchestrator Cloud.", outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		expect(screen.getByRole("button", { name: "Move to cloud" })).toBeDisabled();
	});

	it("skips a session that cannot move and says why", () => {
		scripts.set("w3", { unavailable: "w3 is on the default branch", outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		expect(screen.getByText("w3 is on the default branch")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Move to cloud" })).toBeEnabled();
	});

	it("shows a failed move's error, keeps the dialog, and offers to try again", async () => {
		scripts.set("w2", { outcome: "failed" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await screen.findByText("2 of 3 moved. The others stay on this computer; each row says why.");
		expect(screen.getAllByRole("alert").some((node) => node.textContent?.includes("push refused"))).toBe(true);
		expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
		expect(capture).toHaveBeenCalledWith("ao.renderer.cloud_suggestion_accepted", expect.objectContaining({ result: "partial" }));
		// Trying again moves the failed one and closes, without counting the acceptance twice.
		scripts.set("w2", { outcome: "moved" });
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w1", "w2", "w3", "w2"]);
		expect(capture.mock.calls.filter(([event]) => event === "ao.renderer.cloud_suggestion_accepted")).toHaveLength(1);
	});

	it("does not record acceptance when nothing moved", async () => {
		for (const id of ["w1", "w2", "w3"]) scripts.set(id, { outcome: "failed" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await screen.findByText(/0 of 3 moved/);
		expect(capture).not.toHaveBeenCalledWith("ao.renderer.cloud_suggestion_accepted", expect.anything());
		expect(Object.keys(useCloudSuggestionsStore.getState().history.open)).toHaveLength(1);
	});

	it("Cancel leaves everything as it was", async () => {
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(useCloudSuggestionsStore.getState().batchMove).toBeUndefined();
		expect(started).toEqual([]);
		expect(Object.keys(useCloudSuggestionsStore.getState().history.open)).toHaveLength(1);
	});

	it("leaves out sessions that can no longer move", () => {
		renderWithApp(<MoveSessionsDialog />, [workerSession("w1"), workerSession("w2", { movedTo: { orgId: "o", sessionId: "c" } }), workerSession("w3", { isTerminated: true })]);
		open();
		expect(screen.getByRole("heading", { name: "Move 1 session to cloud" })).toBeInTheDocument();
	});
});

// MoveCloudAccess's own sign-in and GitHub steps are covered by MoveSessionDialog.test.tsx.
vi.mock("../../MoveCloudAccess", () => ({
	MoveCloudAccess: ({ access, repos }: { access: string; repos?: string[] }) => <p data-testid="move-access">{access}:{(repos ?? []).join(",")}</p>,
}));

describe("what the moves need first", () => {
	it("asks once above the rows: signing in first, then GitHub for each repository", async () => {
		scripts.set("w1", { outcome: "moved", unavailable: "Sign in", access: "sign_in" });
		scripts.set("w2", { outcome: "moved", unavailable: "GitHub", access: "github" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open(["w1", "w2"]);
		expect(await screen.findByTestId("move-access")).toHaveTextContent("sign_in:");
		expect(screen.getAllByText("Waiting on the step above")).toHaveLength(2);
		expect(screen.getByTestId("move-sessions-submit")).toBeDisabled();
	});

	it("names the repositories GitHub must reach once signed in", async () => {
		scripts.set("w1", { outcome: "moved", unavailable: "GitHub", access: "github" });
		scripts.set("w3", { outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open(["w1", "w3"]);
		expect(await screen.findByTestId("move-access")).toHaveTextContent("github:acme/api");
	});
});

describe("after the moves", () => {
	it("stays open and says so when a session moved but this computer could not finish it", async () => {
		scripts.set("w1", { outcome: "moved" });
		scripts.set("w3", { outcome: "moved", completeError: true });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open(["w1", "w3"]);
		const user = userEvent.setup();
		await user.click(await screen.findByTestId("move-sessions-submit"));
		expect(await screen.findByText(/This computer has not marked it as moved yet/)).toBeTruthy();
		expect(screen.getByTestId("move-sessions-dialog")).toBeTruthy();
		expect(useUiStore.getState().globalToast).toBeFalsy();
	});

	it("keeps asking for access after moving the sessions that were ready", async () => {
		scripts.set("w1", { outcome: "moved" });
		scripts.set("w3", { outcome: "moved", unavailable: "GitHub", access: "github" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open(["w1", "w3"]);
		const user = userEvent.setup();
		await user.click(await screen.findByTestId("move-sessions-submit"));
		await waitFor(() => expect(started).toEqual(["w1"]));
		expect(await screen.findByTestId("move-access")).toHaveTextContent("github:acme/api");
	});
});

describe("what counts as the whole batch", () => {
	it("closes with the success toast when every session that could move moved", async () => {
		scripts.set("w1", { outcome: "moved" });
		scripts.set("w3", { outcome: "moved", unavailable: "The move includes Git LFS files, which cannot move yet." });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open(["w1", "w3"]);
		const user = userEvent.setup();
		await user.click(await screen.findByTestId("move-sessions-submit"));
		await waitFor(() => expect(useCloudSuggestionsStore.getState().batchMove).toBeUndefined());
		expect(useUiStore.getState().globalToast?.title).toBeTruthy();
		const accepted = capture.mock.calls.find(([event]) => event === "ao.renderer.cloud_suggestion_accepted");
		expect(accepted?.[1]).toMatchObject({ result: "moved" });
	});
});

describe("moving a whole project", () => {
	const project = [workerSession("w1"), workerSession("w2"), workerSession("o1", { kind: "orchestrator" })];
	const openProject = (cli?: { id: string; cancelled?: boolean }) => act(() => {
		useCloudSuggestionsStore.setState({ [cli ? "cliMove" : "batchMove"]: { sessionIds: [], project: { id: "p1", name: "api-service" }, cli, surface: "session_header" } });
	});

	it("moves the orchestrator first, stops at the first failure, and goes on from there", async () => {
		scripts.set("w1", { outcome: "failed" });
		renderWithApp(<MoveSessionsDialog />, project);
		openProject();
		await userEvent.click(screen.getByRole("button", { name: "Move project" }));
		await screen.findByText("Moved 1 of 3, then stopped");
		expect(started).toEqual(["o1", "w1"]);
		scripts.set("w1", { outcome: "moved" });
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument(), { timeout: 5_000 });
		expect(started).toEqual(["o1", "w1", "w1", "w2"]);
		expect(startedInto).toEqual(["cp", "cp", "cp", "cp"]);
	});

	it("moves nothing while one of its sessions cannot move", async () => {
		scripts.set("w2", { unavailable: "w2 is on the default branch", outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, project);
		openProject({ id: "m1" });
		await waitFor(() => expect(reports).toEqual([expect.objectContaining({ state: "failed", error: expect.stringMatching(/"[^"]+" did not move: w2 is on the default branch/) })]));
		expect(started).toEqual([]);
	});

	it("runs a move asked for in the CLI without a dialog and reports how it ends", async () => {
		renderWithApp(<MoveSessionsDialog />, project);
		openProject({ id: "m1" });
		await waitFor(() => expect(reports.at(-1)).toMatchObject({ state: "done", moved: 3, total: 3, projectId: "cp", sessionId: "cloud-o1" }), { timeout: 5_000 });
		expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument();
		expect(started).toEqual(["o1", "w1", "w2"]);
	});
});
