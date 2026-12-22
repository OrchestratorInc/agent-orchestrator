import { expect, it, vi } from "vitest";
import { apiClient } from "../lib/api-client";
import { connectHost } from "../lib/host-clients";
import { fetchWorkspaceFilePaths } from "./useConversation";

vi.mock("../lib/api-client", async (original) => ({
	...await original<typeof import("../lib/api-client")>(),
	apiClient: { GET: vi.fn() },
}));

it("reads local paths and falls back once for an older local daemon", async () => {
	const get = vi.mocked(apiClient.GET);
	get.mockResolvedValueOnce({ data: { paths: ["README.md", "src/app.ts"], truncated: false } } as never);
	expect((await fetchWorkspaceFilePaths("s-1")).data).toMatchObject({ paths: ["README.md", "src/app.ts"], truncated: false });
	get.mockResolvedValueOnce({ error: { code: "ROUTE_NOT_FOUND", error: "not_found" } } as never);
	get.mockResolvedValue({ data: { sessionId: "s-1", files: [{ path: "README.md", status: "modified" }, { path: "gone.ts", status: "deleted" }], truncated: true } } as never);
	expect((await fetchWorkspaceFilePaths("s-1")).data).toMatchObject({ paths: ["README.md"], truncated: true });
	await fetchWorkspaceFilePaths("s-1");
	expect(get).toHaveBeenCalledTimes(4);
	for (const index of [1, 2]) expect(get).toHaveBeenNthCalledWith(index, "/api/v1/sessions/{sessionId}/workspace/paths", expect.anything());
	for (const index of [3, 4]) expect(get).toHaveBeenNthCalledWith(index, "/api/v1/sessions/{sessionId}/workspace/files", expect.anything());
});

it("never substitutes a local session for an unreachable host", async () => {
	vi.mocked(apiClient.GET).mockClear();
	await expect(connectHost("http://box.invalid")).rejects.toThrow("Remote hosts are unavailable");
	await expect(fetchWorkspaceFilePaths("s-1", "box-a")).rejects.toThrow("not connected");
	expect(apiClient.GET).not.toHaveBeenCalled();
});
