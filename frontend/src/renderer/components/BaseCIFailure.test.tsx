import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { BaseCIBanner, WakeAgentAnyway } from "./BaseCIFailure";

const mocks = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/host-clients")>()),
	clientForSessionHost: () => ({ POST: mocks.post }),
}));

const failure = { pr: 11, repo: "github.com/o/r", branch: "master", baseHead: "abc123", check: "Analyze (csharp)", url: "https://github.com/o/r/actions/runs/9" };
const held = (id: string, pr: number): WorkspaceSession => ({
	id, title: id, workspaceId: "p1", workspaceName: "p", provider: "claude-code", status: "ci_failed", updatedAt: "2026-01-01T00:00:00Z", prs: [],
	displayStatus: "Base CI failing", baseFailure: { ...failure, pr },
});
const orchestrator: WorkspaceSession = { ...held("p1-orch", 0), kind: "orchestrator", baseFailure: undefined, displayStatus: undefined };
const workspaces: WorkspaceSummary[] = [{ id: "p1", name: "p", path: "/p", sessions: [orchestrator] } as WorkspaceSummary];

function wrap(children: ReactNode) {
	return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

describe("BaseCIBanner", () => {
	beforeEach(() => mocks.post.mockReset().mockResolvedValue({ error: undefined }));

	it("says which check holds how many PRs, links the run, and asks the orchestrator once", async () => {
		const user = userEvent.setup();
		render(wrap(<BaseCIBanner sessions={[held("w1", 11), held("w2", 12)]} workspaces={workspaces} />));
		expect(screen.getByRole("status")).toHaveTextContent("Base CI failing: Analyze (csharp) fails on master · PRs held: 2");
		expect(screen.getByRole("link", { name: "Failing run" })).toHaveAttribute("href", failure.url);
		await user.click(screen.getByRole("button", { name: "Ask orchestrator to fix" }));
		expect(mocks.post).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/send", expect.objectContaining({ params: { path: { sessionId: "p1-orch" } } }));
		expect(mocks.post.mock.calls[0][1].body.message).toContain("holds 2 PR(s): #11 (w1), #12 (w2)");
		expect(await screen.findByRole("button", { name: "Orchestrator asked" })).toBeDisabled();
	});

	it("opens the session fixing it on the held session's host", async () => {
		const user = userEvent.setup();
		const open = vi.fn();
		const openSessionFor = vi.fn(() => open);
		const fixed = { ...held("w1", 11), hostId: "remote-1", baseFailure: { ...failure, pr: 11, fixPr: 20, fixUrl: "https://github.com/o/r/pull/20", fixSession: "w9" } };
		render(wrap(<BaseCIBanner openSessionFor={openSessionFor} sessions={[fixed]} workspaces={workspaces} />));
		expect(screen.getByRole("link", { name: "Fix #20" })).toHaveAttribute("href", "https://github.com/o/r/pull/20");
		await user.click(screen.getByRole("button", { name: "w9" }));
		expect(openSessionFor).toHaveBeenCalledWith("w9", "remote-1");
		expect(open).toHaveBeenCalled();
	});

	it("shows nothing when no base check fails", () => {
		const { container } = render(wrap(<BaseCIBanner sessions={[{ ...held("w1", 11), baseFailure: undefined }]} workspaces={workspaces} />));
		expect(container).toBeEmptyDOMElement();
	});
});

describe("WakeAgentAnyway", () => {
	beforeEach(() => mocks.post.mockReset().mockResolvedValue({ error: undefined }));

	it("wakes a Base CI failing card's agent and says so", async () => {
		const user = userEvent.setup();
		render(wrap(<WakeAgentAnyway session={held("w1", 11)} />));
		await user.click(screen.getByRole("button", { name: "Wake agent anyway" }));
		expect(mocks.post.mock.calls[0][1]).toMatchObject({ params: { path: { sessionId: "w1" } }, body: { userAuthored: true } });
		expect(mocks.post.mock.calls[0][1].body.message).toContain("Your PR #11 fails Analyze (csharp)");
		expect(await screen.findByRole("button", { name: "Agent woken" })).toBeDisabled();
	});

	it("is not offered on other cards", () => {
		const { container } = render(wrap(<WakeAgentAnyway session={{ ...held("w1", 11), displayStatus: "CI failing" }} />));
		expect(container).toBeEmptyDOMElement();
	});
});
