import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { PILOT_PROJECT, QUEUE_CONTRACT, type QueueRoles } from "../../shared/pilot-tree";
import { aoBridge } from "../lib/bridge";
import type { WorkspaceSession } from "../types/workspace";
import { PilotAgentGroups } from "./PilotAgentGroups";

const list = (...entries: { session: WorkspaceSession; host?: string }[]) =>
	<PilotAgentGroups projects={[{ id: PILOT_PROJECT, name: "Shared tasks", entries }]} activeProject={PILOT_PROJECT} select={vi.fn()} />;
import { applyRoleChoice, PilotQueueVersion, PilotRolePicker, PilotRoleRequests, queueRoleOf } from "./PilotRoles";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const session = (id: string, title: string) => ({ id, title, provider: "codex", kind: "worker" } as unknown as WorkspaceSession);
const alice = { session: session("ao-1", "Alice") };
const bob = { session: session("ao-2", "Bob"), host: "paired" };
const roles: QueueRoles = {
	actor: "principal",
	agents: [
		{ id: "codex-a", tier: "planner", role: "planner", provider: "codex", revision: 2, host: "pc", session: "ao-1" },
		{ id: "codex-b", tier: "worker", role: "worker", provider: "codex", revision: 1, host: "the-closet", session: "ao-2" },
	],
	requests: [{ id: "R-1", agent: "codex-b", role: "orchestrator", requester: "codex-b", reason: "I lead the release.",
		created_at: "2026-12-21T08:00:00Z", state: "pending", decided_by: null, decided_at: null, note: null }],
	presets: [{ host: "pc", session: "ao-9", role: "orchestrator", created_at: "2026-12-21T08:00:00Z" }],
};

function wrap(children: ReactNode) {
	return render(<QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>);
}

it("finds the queue role of a chat by host and AO session", () => {
	expect(queueRoleOf(roles, "ao-1").role).toBe("planner");
	expect(queueRoleOf(roles, "ao-1", "paired").role).toBeNull();
	expect(queueRoleOf(roles, "ao-2", "paired").pending?.id).toBe("R-1");
	expect(queueRoleOf(roles, "ao-9")).toEqual({ role: "orchestrator" });
	expect(queueRoleOf(undefined, "ao-1")).toEqual({ role: null });
});

it("shows each agent's role and lets the Principal change it from the agent menu", async () => {
	vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue(roles);
	const changeRole = vi.spyOn(aoBridge.remotes, "changeRole").mockResolvedValue({ ok: true });
	const unknown = { session: session("ao-5", "Carol") };
	wrap(list(alice, bob, unknown));
	expect(await screen.findByText(/Planner/)).toBeTruthy();
	expect(screen.getByText(/Requested Orchestrator/)).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "Agent menu for Bob" }));
	await userEvent.click(await screen.findByRole("menuitemradio", { name: "Planner" }));
	expect(changeRole).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "set", role: "planner", agent: "codex-b" }), PILOT_PROJECT);
	// A chat that has not used the queue keeps the role until it registers.
	await userEvent.click(screen.getByRole("button", { name: "Agent menu for Carol" }));
	await userEvent.click(await screen.findByRole("menuitemradio", { name: "Orchestrator" }));
	expect(changeRole).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "preset", role: "orchestrator", host: "pc", session: "ao-5" }), PILOT_PROJECT);
});

it("shows the error when the home refuses a role change", async () => {
	vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue(roles);
	vi.spyOn(aoBridge.remotes, "changeRole").mockResolvedValue({ code: "TASK_FORBIDDEN", error: "Only the Principal can set a role" });
	wrap(list(alice));
	await userEvent.click(await screen.findByRole("button", { name: "Agent menu for Alice" }));
	await userEvent.click(await screen.findByRole("menuitemradio", { name: "Worker" }));
	expect((await screen.findByRole("alert")).textContent).toBe("Only the Principal can set a role");
});

it("hides the role menu from an agent identity", async () => {
	vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue({ ...roles, actor: "codex-a" });
	wrap(<>{list(alice)}<PilotRoleRequests project={PILOT_PROJECT} entries={[alice]} /></>);
	expect(await screen.findByText(/Planner/)).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Agent menu for Alice" })).toBeNull();
	expect(screen.queryByRole("region", { name: "Role requests" })).toBeNull();
});

it("lets the Principal approve or deny a pending role request", async () => {
	vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue(roles);
	const changeRole = vi.spyOn(aoBridge.remotes, "changeRole").mockResolvedValue({ ok: true });
	wrap(<PilotRoleRequests project={PILOT_PROJECT} entries={[alice, bob]} />);
	expect(await screen.findByText("I lead the release.")).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "Approve Orchestrator for Bob" }));
	expect(changeRole).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "approve", request: "R-1" }), PILOT_PROJECT);
	await userEvent.click(screen.getByRole("button", { name: "Deny Orchestrator for Bob" }));
	expect(changeRole).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "deny", request: "R-1" }), PILOT_PROJECT);
});

it("gives a new chat the role from the new-agent form, and Worker needs no change", async () => {
	const changeRole = vi.spyOn(aoBridge.remotes, "changeRole").mockResolvedValue({ ok: true });
	const client = new QueryClient();
	expect(await applyRoleChoice(client, PILOT_PROJECT, "ao-3")).toBe("");
	expect(changeRole).not.toHaveBeenCalled();
	wrap(<PilotRolePicker disabled={false} />);
	await userEvent.click(screen.getByRole("button", { name: "Agent role: Worker" }));
	await userEvent.click(await screen.findByRole("menuitemradio", { name: "Planner" }));
	expect(screen.getByRole("button", { name: "Agent role: Planner" })).toBeTruthy();
	expect(await applyRoleChoice(client, PILOT_PROJECT, "ao-3", "paired")).toBe("");
	expect(changeRole).toHaveBeenCalledWith(expect.objectContaining({ kind: "preset", role: "planner", host: "the-closet", session: "ao-3" }), PILOT_PROJECT);
	// The choice applies to one chat only.
	await applyRoleChoice(client, PILOT_PROJECT, "ao-4");
	expect(changeRole).toHaveBeenCalledOnce();
});

it("warns the Principal when the queue home has a different queue contract", async () => {
	const read = vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue({ ...roles, contract: QUEUE_CONTRACT + 1 });
	wrap(<PilotQueueVersion project={PILOT_PROJECT} />);
	const alert = await screen.findByRole("alert");
	expect(alert.textContent).toContain(`queue contract ${QUEUE_CONTRACT + 1}`);
	expect(alert.textContent).toContain(`This desktop uses contract ${QUEUE_CONTRACT}`);
	cleanup();
	// A home from before queue contracts gives no contract. It is contract 1.
	read.mockResolvedValue(roles);
	wrap(<PilotQueueVersion project={PILOT_PROJECT} />);
	expect((await screen.findByRole("alert")).textContent).toContain("queue contract 1");
});

it("shows no warning when the contracts agree", async () => {
	const read = vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue({ ...roles, contract: QUEUE_CONTRACT });
	wrap(<PilotQueueVersion project={PILOT_PROJECT} />);
	await vi.waitFor(() => expect(read).toHaveBeenCalled());
	await new Promise(resolve => setTimeout(resolve, 0));
	expect(screen.queryByRole("alert")).toBeNull();
});
