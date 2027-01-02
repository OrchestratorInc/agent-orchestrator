import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { useNeedsYou } from "./useNeedsYou";

const cloud = vi.hoisted(() => ({ features: [] as string[], listNeedsYou: vi.fn() }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: { listNeedsYou: cloud.listNeedsYou }, userId: "u1" }) }));
vi.mock("./useCloudOffering", () => ({ useCloudOffering: () => ({ features: cloud.features }) }));

const sessions = [{ id: "w1", title: "Login", kind: "worker", status: "needs_input", prs: [] }] as unknown as WorkspaceSession[];

function render() {
	const client = new QueryClient();
	const view = renderHook(() => useNeedsYou("p1", { cloudOrgId: "org-1" }, sessions, true), {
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
