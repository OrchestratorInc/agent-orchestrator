import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp";
import type { WorkspaceSession } from "../types/workspace";
import { ResumeAgentControl } from "./ResumeAgentControl";

const { restartSessionAgent, localPost, clientForSessionHost } = vi.hoisted(() => {
	const localPost = vi.fn();
	return { restartSessionAgent: vi.fn(), localPost, clientForSessionHost: vi.fn(() => ({ POST: localPost })) };
});
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ ready: true, baseUrl: "", client: { restartSessionAgent } }) }));
vi.mock("../lib/host-clients", () => ({ clientForSessionHost }));
vi.mock("../hooks/useCanResumeAgent", () => ({ useCanResumeAgent: (session: WorkspaceSession) => !session.cloud }));
vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));

const cloudSession: WorkspaceSession = {
	id: "cloud-1", workspaceId: "proj-1", workspaceName: "app", title: "Fix login",
	provider: "claude-code", kind: "worker", status: "idle", mode: "tui",
	createdAt: "2026-11-25T00:00:00Z", updatedAt: "2026-11-25T00:00:00Z",
	activity: { state: "exited", lastActivityAt: "2026-11-25T00:00:00Z" },
	cloud: { orgId: "org-1" }, prs: [],
};

const localSession: WorkspaceSession = { ...cloudSession, cloud: undefined };

function renderControl(initial = cloudSession) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	const control = (session: WorkspaceSession) => (
		<QueryClientProvider client={client}>
			<ResumeAgentControl session={session} hostId={session.hostId} />
		</QueryClientProvider>
	);
	const { rerender } = render(control(initial));
	return { client, show: (session: WorkspaceSession) => rerender(control(session)) };
}

beforeEach(() => {
	restartSessionAgent.mockReset();
	localPost.mockReset();
	clientForSessionHost.mockClear();
});

it.each([
	["local to Cloud", "succeeds", localSession, cloudSession],
	["local to Cloud", "fails", localSession, cloudSession],
	["Cloud to local", "succeeds", cloudSession, localSession],
	["Cloud to local", "fails", cloudSession, localSession],
	["between daemon hosts", "succeeds", { ...localSession, hostId: "host-a" }, { ...localSession, hostId: "host-b" }],
	["between Cloud organizations", "succeeds", cloudSession, { ...cloudSession, cloud: { orgId: "org-2" } }],
] as const)("keeps same-ID resumes independent switching %s when the first request %s", async (_direction, result, first, second) => {
	const user = userEvent.setup();
	const button = () => screen.getByRole("button", { name: "Resume agent" });
	const start = async (session: WorkspaceSession) => {
		const request = Promise.withResolvers<void>();
		(session.cloud ? restartSessionAgent : localPost).mockReturnValueOnce(
			request.promise.then(() => session.cloud ? { requested: true } : { data: {} }),
		);
		await user.click(button());
		if (session.cloud) {
			expect(restartSessionAgent).toHaveBeenLastCalledWith(session.cloud.orgId, session.id);
		} else {
			expect(clientForSessionHost).toHaveBeenLastCalledWith(session.hostId);
			expect(localPost).toHaveBeenLastCalledWith("/api/v1/sessions/{sessionId}/resume-agent", {
				params: { path: { sessionId: session.id } },
			});
		}
		await waitFor(() => expect(button()).toBeDisabled());
		return request;
	};
	const { client, show } = renderControl(first);
	const older = await start(first);
	show(second);
	expect(button()).toBeEnabled();
	const newer = await start(second);
	expect(client.isMutating()).toBe(2);
	show(first);
	expect(button()).toBeDisabled();
	show(second);
	expect(button()).toBeDisabled();

	if (result === "fails") older.reject(new Error("Late resume failure"));
	else older.resolve();
	await waitFor(() => expect(client.isMutating()).toBe(1));
	expect(button()).toBeDisabled();
	expect(screen.queryByRole("status")).toBeNull();
	show(first);
	expect(button()).toBeEnabled();
	show(second);
	expect(button()).toBeDisabled();
	newer.resolve();
	await waitFor(() => expect(button()).toBeEnabled());
});

describe("ResumeAgentControl on a Cloud session", () => {
	it("says the session is moving right now when Cloud will not restart it mid-export", async () => {
		restartSessionAgent.mockRejectedValueOnce(new CloudCpError("move in progress (CP text)", { status: 409, code: "MOVE_IN_PROGRESS" }));
		renderControl();
		await userEvent.click(screen.getByRole("button", { name: "Resume agent" }));
		expect(await screen.findByText(
			"This session is moving to another computer right now. Restart its agent once the move has finished or failed.",
		)).toBeTruthy();
		expect(screen.queryByText("move in progress (CP text)")).toBeNull();
		expect(restartSessionAgent).toHaveBeenCalledWith("org-1", "cloud-1");
	});

	it("restarts it once the move has finished or failed", async () => {
		restartSessionAgent.mockResolvedValueOnce({ requested: true });
		renderControl();
		await userEvent.click(screen.getByRole("button", { name: "Resume agent" }));
		await waitFor(() => expect(restartSessionAgent).toHaveBeenCalledWith("org-1", "cloud-1"));
		expect(screen.queryByRole("status")).toBeNull();
	});
});
