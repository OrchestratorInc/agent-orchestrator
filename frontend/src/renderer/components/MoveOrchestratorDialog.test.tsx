import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MoveError, type MoveHereResult, type MoveResult } from "../lib/move-session";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";

type Script = { unavailable?: string; access?: "sign_in"; outcome?: "moved" | "failed"; until?: Promise<void> };
const scripts = vi.hoisted(() => new Map<string, Script>());
const started = vi.hoisted(() => [] as { id: string; projectId?: string }[]);
vi.mock("../hooks/useSessionMove", () => ({
	MOVE_STEPS: ["stop", "export", "import", "complete"],
	planRefused: () => false,
	useSessionMove: (session: WorkspaceSession) => {
		const script = scripts.get(session.id) ?? {};
		const [result, setResult] = useState<MoveResult>();
		const [error, setError] = useState<Error>();
		return {
			loading: false, unavailable: script.unavailable, access: script.access, accessRepos: [], target: { orgId: "org", projectId: "", harness: "claude-code" },
			steps: ["project", "stop", "export", "import", "complete"], changes: [], withheld: [], branch: "", repo: "", repoName: "", moving: false,
			step: result ? "complete" : error ? "import" : undefined, result, error, createdProjectId: () => undefined,
			start: async (options: { projectId?: string } = {}) => {
				started.push({ id: session.id, ...options });
				await scripts.get(session.id)?.until;
				if ((scripts.get(session.id) ?? {}).outcome === "failed") {
					setError(new MoveError("Cloud is full", "import", "WORKER_SLOTS_FULL", true));
					return undefined;
				}
				const moved = { projectId: "twin", sessionId: `cloud-${session.id}`, conversation: "transcript" } as MoveResult;
				setError(undefined);
				setResult(moved);
				return moved;
			},
		};
	},
}));
const billing = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("../hooks/useCloudBilling", () => ({ useCloudBilling: () => billing }));
const here = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("../hooks/useMoveOrchestratorHere", () => ({ useMoveOrchestratorHere: () => here.value }));
const listed = vi.hoisted(() => ({ workspaces: [] as unknown[] }));
vi.mock("../hooks/useWorkspaceQuery", async (importOriginal) => ({ ...(await importOriginal<object>()), useWorkspaceQuery: () => ({ data: listed.workspaces }) }));
const goTo = vi.hoisted(() => vi.fn());
vi.mock("../lib/navigate-to-session", async (importOriginal) => ({ ...(await importOriginal<object>()), useOpenOrchestrator: () => goTo }));

import { renderWithApp, workerSession } from "./cloud-suggestions/__tests__/helpers";
import { MoveOrchestratorHere, MoveOrchestratorToCloud } from "./MoveOrchestratorDialog";

const orchestrator = { ...workerSession("o1"), kind: "orchestrator", title: "Ops", workspaceId: "ops" } as WorkspaceSession;
const workers = ["w1", "w2", "w3"].map((id) => ({ ...workerSession(id), workspaceId: "ops" }));
const plan = (room: number) => ({
	enabled: true, exempt: false, entitled: true,
	limits: { plan: "pro", maxActiveSandboxes: 12, maxRunningSandboxes: room, orchestratorSlots: 0, windowHours: 5, windowSessionHours: 10, weeklySessionHours: 40, manualResetsPerMonth: 0 },
	usage: { activeOrchestrators: 0, activeWorkers: 0, runningOrchestrators: 0, runningWorkers: 0 },
});
const onClose = vi.fn();
const tick = (id: string) => screen.getByRole("checkbox", { name: `Bring billing: ${id} along` });

beforeEach(() => {
	scripts.clear();
	started.length = 0;
	billing.data = undefined;
	onClose.mockReset();
	goTo.mockReset();
	listed.workspaces = [{ id: "ops", name: "ops", path: "/ops", identity: { name: "Ops" }, sessions: [orchestrator, ...workers] } as unknown as WorkspaceSummary];
});

describe("moving an orchestrator to Cloud", () => {
	it("moves it first, then the ticked workers one after another into its Cloud project, and opens it", async () => {
		renderWithApp(<MoveOrchestratorToCloud session={orchestrator} onClose={onClose} />);
		expect(screen.getByRole("heading", { name: "Move Ops to Cloud" })).toBeVisible();
		await userEvent.click(tick("w2"));
		expect(screen.getByText("Stays on this computer and reports to it in Cloud.")).toBeVisible();
		await userEvent.click(screen.getByRole("button", { name: "Move to Cloud" }));
		await waitFor(() => expect(goTo).toHaveBeenCalledWith("twin"));
		expect(started).toEqual([{ id: "o1" }, { id: "w1", projectId: "twin" }, { id: "w3", projectId: "twin" }]);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("is one move from the orchestrator to its last worker, with no way out or Try again in between", async () => {
		const done = new Map<string, () => void>();
		for (const id of ["o1", "w1"]) scripts.set(id, { until: new Promise((resolve) => done.set(id, resolve)) });
		renderWithApp(<MoveOrchestratorToCloud session={orchestrator} onClose={onClose} />);
		const seen = new Set<string>();
		const watch = new MutationObserver(() => {
			for (const button of screen.queryAllByRole("button")) if (!button.hasAttribute("disabled")) seen.add(button.textContent ?? "");
		});
		await userEvent.click(screen.getByRole("button", { name: "Move to Cloud" }));
		watch.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
		expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
		done.get("o1")?.();
		await waitFor(() => expect(started.map(({ id }) => id)).toEqual(["o1", "w1"]));
		watch.disconnect();
		expect([...seen]).toEqual([]);
		done.get("w1")?.();
		await waitFor(() => expect(goTo).toHaveBeenCalledWith("twin"));
	});

	it("says before the move which workers the plan has no room for, and leaves them here", async () => {
		billing.data = plan(2);
		renderWithApp(<MoveOrchestratorToCloud session={orchestrator} onClose={onClose} />);
		expect(tick("w1")).toBeChecked();
		expect(tick("w2")).not.toBeChecked();
		expect(tick("w3")).toBeDisabled();
		expect(screen.getAllByText("Stays here: your Cloud plan has no room for it now.")).toHaveLength(2);
		// The room that unticking one leaves is offered to the others, never taken.
		await userEvent.click(tick("w1"));
		for (const id of ["w1", "w2", "w3"]) {
			expect(tick(id)).not.toBeChecked();
			expect(tick(id)).toBeEnabled();
		}
		await userEvent.click(tick("w2"));
		expect(tick("w1")).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Move to Cloud" }));
		await waitFor(() => expect(goTo).toHaveBeenCalled());
		expect(started.map(({ id }) => id)).toEqual(["o1", "w2"]);
	});

	it("moves no worker when the orchestrator could not move, and Try again starts over", async () => {
		scripts.set("o1", { outcome: "failed" });
		renderWithApp(<MoveOrchestratorToCloud session={orchestrator} onClose={onClose} />);
		await userEvent.click(screen.getByRole("button", { name: "Move to Cloud" }));
		expect(await screen.findByText("It keeps running here, unchanged.")).toBeVisible();
		expect(started.map(({ id }) => id)).toEqual(["o1"]);
		scripts.delete("o1");
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(goTo).toHaveBeenCalled());
		expect(started.map(({ id }) => id)).toEqual(["o1", "o1", "w1", "w2", "w3"]);
	});

	it("keeps a worker that failed here, and Try again moves only that one", async () => {
		scripts.set("w2", { outcome: "failed" });
		renderWithApp(<MoveOrchestratorToCloud session={orchestrator} onClose={onClose} />);
		await userEvent.click(screen.getByRole("button", { name: "Move to Cloud" }));
		expect(await screen.findByText(/The orchestrator moved\. The workers that didn’t move/)).toBeVisible();
		expect(goTo).not.toHaveBeenCalled();
		scripts.delete("w2");
		started.length = 0;
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(goTo).toHaveBeenCalledWith("twin"));
		expect(started).toEqual([{ id: "w2", projectId: "twin" }]);
	});

	it("says why it can't move and offers no Move", () => {
		scripts.set("o1", { unavailable: "Orchestrator Cloud does not run Cursor." });
		renderWithApp(<MoveOrchestratorToCloud session={orchestrator} onClose={onClose} />);
		expect(screen.getByText("Orchestrator Cloud does not run Cursor.")).toBeVisible();
		expect(screen.getByRole("button", { name: "Move to Cloud" })).toBeDisabled();
	});

	it("asks to sign in when signed out", () => {
		scripts.set("o1", { access: "sign_in" });
		renderWithApp(<MoveOrchestratorToCloud session={orchestrator} onClose={onClose} />);
		expect(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
		expect(screen.queryByRole("button", { name: "Move to Cloud" })).toBeNull();
	});
});

describe("moving an orchestrator to this computer", () => {
	const cloudOrchestrator = { ...orchestrator, id: "c1", cloud: { orgId: "org" } } as unknown as WorkspaceSession;
	const move = (over: object = {}) => {
		here.value = { steps: ["stop", "export", "import", "complete"], loading: false, ready: true, moving: false, name: "Ops", workers: 2, start: vi.fn(async () => ({ projectId: "ops", sessionId: "o2", warnings: [] }) as unknown as MoveHereResult), ...over };
	};

	it("says its Cloud workers keep running, moves, and opens it here", async () => {
		move();
		renderWithApp(<MoveOrchestratorHere session={cloudOrchestrator} orgId="org" onClose={onClose} />);
		expect(screen.getByText("2 workers keep running in Cloud and report to it here.")).toBeVisible();
		await userEvent.click(screen.getByRole("button", { name: "Move here" }));
		await waitFor(() => expect(goTo).toHaveBeenCalledWith("ops"));
		expect(onClose).toHaveBeenCalled();
	});

	it("lists the files that would be deleted with the Cloud session", () => {
		move({ looseFiles: { id: "files-1", total: 2, paths: ["notes/", "todo.md"] } });
		renderWithApp(<MoveOrchestratorHere session={cloudOrchestrator} orgId="org" onClose={onClose} />);
		expect(screen.getByRole("list", { name: /2 files or folders are in no repository/ })).toHaveTextContent("notes/todo.md");
		expect(screen.getByRole("button", { name: "Move here" })).toBeEnabled();
	});

	it("waits for one that is not ready in Cloud yet, and says so", () => {
		move({ loading: true, ready: false, starting: true });
		renderWithApp(<MoveOrchestratorHere session={cloudOrchestrator} orgId="org" onClose={onClose} />);
		expect(screen.getByText("Waiting for this session to be ready in Cloud.")).toBeVisible();
		expect(screen.getByRole("button", { name: "Move here" })).toBeDisabled();
	});

	it("says when Cloud kept its copy", async () => {
		move({ start: vi.fn(async () => ({ projectId: "ops", sessionId: "o2", warnings: [], keptInCloud: true, copyInUse: true }) as unknown as MoveHereResult) });
		renderWithApp(<MoveOrchestratorHere session={cloudOrchestrator} orgId="org" onClose={onClose} />);
		await userEvent.click(screen.getByRole("button", { name: "Move here" }));
		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toMatch("The Cloud session was used again after the move"));
	});

	it("shows a failed step with Try again and what still runs", () => {
		move({ step: "import", error: new MoveError("refused", "import", "ORCHESTRATOR_RUNNING", true) });
		renderWithApp(<MoveOrchestratorHere session={cloudOrchestrator} orgId="org" onClose={onClose} />);
		expect(screen.getByText("It keeps running in Cloud, unchanged.")).toBeVisible();
		expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
	});

	it("can't be closed while it moves", async () => {
		move({ step: "export", moving: true });
		renderWithApp(<MoveOrchestratorHere session={cloudOrchestrator} orgId="org" onClose={onClose} />);
		await userEvent.keyboard("{Escape}");
		expect(onClose).not.toHaveBeenCalled();
	});
});
