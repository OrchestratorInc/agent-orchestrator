import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { needsYouFromSessions, useNeedsYou } from "./useNeedsYou";
import type { OrchestratorTarget } from "./useProjectBot";

const cloud = vi.hoisted(() => ({ features: [] as string[], listNeedsYou: vi.fn() }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: { listNeedsYou: cloud.listNeedsYou }, userId: "u1" }) }));
vi.mock("./useCloudOffering", () => ({ useCloudOffering: () => ({ features: cloud.features }) }));

const daemon = vi.hoisted(() => ({ GET: vi.fn() }));
vi.mock("../lib/host-clients", () => ({ clientForSessionHost: () => daemon }));

const sessions = [{ id: "w1", title: "Login", kind: "worker", status: "needs_input", prs: [] }] as unknown as WorkspaceSession[];

function render(target: OrchestratorTarget = { cloudOrgId: "org-1" }, known = sessions) {
	const client = new QueryClient();
	const view = renderHook(() => useNeedsYou("p1", target, known, true), {
		wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	return { ...view, client };
}

describe("useNeedsYou in Cloud", () => {
	beforeEach(() => {
		cloud.features = ["orchestrator.needs-you"];
		cloud.listNeedsYou.mockReset();
	});

	it("names each item's card in the worker's chat", async () => {
		cloud.listNeedsYou.mockResolvedValue({ items: [
			{ id: "permission:r1", kind: "permission", sessionId: "w1", sessionName: "Login", requestId: "r1" },
			{ id: "question:r2", kind: "question", title: "Which database?", sessionId: "w1", sessionName: "Login", requestId: "r2" },
			{ id: "failed:w1", kind: "failed", sessionId: "w1", sessionName: "Login" },
		] });
		const { result } = render();
		await waitFor(() => expect(result.current).toHaveLength(3));
		expect(cloud.listNeedsYou).toHaveBeenCalledWith("org-1", "p1", expect.anything());
		expect(result.current.map((item) => item.activityId)).toEqual(["cloud-approval-r1", "cloud-input-r2", undefined]);
	});

	it("shows what the session list says when the control plane has no list or it cannot be read", async () => {
		cloud.features = [];
		expect(render().result.current.map((item) => item.id)).toEqual(["question:w1"]);
		expect(cloud.listNeedsYou).not.toHaveBeenCalled();
		cloud.features = ["orchestrator.needs-you"];
		cloud.listNeedsYou.mockRejectedValue(new Error("offline"));
		const { result } = render();
		await waitFor(() => expect(result.current.map((item) => item.id)).toEqual(["question:w1"]));
	});

	it("adds what the session list says once the list can no longer be read", async () => {
		const known = { id: "failed:w2", kind: "failed", sessionId: "w2", sessionName: "Theme" };
		cloud.listNeedsYou.mockResolvedValueOnce({ items: [known] }).mockRejectedValue(new Error("offline"));
		const { result, client } = render();
		await waitFor(() => expect(result.current.map((item) => item.id)).toEqual(["failed:w2"]));
		await act(() => client.invalidateQueries());
		await waitFor(() => expect(result.current.map((item) => item.id)).toEqual(["failed:w2", "question:w1"]));
	});
});

describe("a pull request to review", () => {
	const review = { id: "review:1", kind: "review", title: "Add logout", sessionId: "w1", sessionName: "Login", prUrl: "https://github.com/o/r/pull/8" };
	const merge = { ...review, id: "merge:2", kind: "merge", title: "Add login", prUrl: "https://github.com/o/r/pull/7" };

	it.each([["this computer", {}], ["a remote machine", { hostId: "h1" }], ["Cloud", { cloudOrgId: "org-1" }]])("is hidden when an older server on %s lists it", async (_name, target) => {
		cloud.features = ["orchestrator.needs-you"];
		cloud.listNeedsYou.mockReset().mockResolvedValue({ items: [review, merge] });
		daemon.GET.mockReset().mockResolvedValue({ data: { items: [review, merge] } });
		const { result } = render(target);
		await waitFor(() => expect(result.current.map((item) => item.id)).toEqual(["merge:2"]));
	});

	it("is not derived from the session list, and does not count as ready to merge", () => {
		const pr = (number: number, review: string, mergeability = "mergeable") => ({ url: `https://github.com/o/r/pull/${number}`, number, state: "open", ci: "passing", review, mergeability, reviewComments: false });
		const worker = { id: "w1", title: "Login", kind: "worker", status: "idle", prs: [pr(6, "review_required", "blocked"), pr(7, "approved"), pr(8, "review_required"), pr(9, "changes_requested"), pr(10, "none")] };
		expect(needsYouFromSessions([worker] as unknown as WorkspaceSession[]).map((item) => [item.kind, item.prUrl])).toEqual([
			["merge", "https://github.com/o/r/pull/7"],
			["merge", "https://github.com/o/r/pull/10"],
		]);
	});
});
