// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	deleteAccountRemoteHost: vi.fn(async (_baseUrl: string, _hostId: string) => undefined),
	remove: vi.fn(async (_url: string) => undefined),
	list: vi.fn(async (): Promise<Array<{ hostId: string; url: string }>> => []),
	disconnectHost: vi.fn(async (_hostId: string) => undefined),
	refresh: vi.fn(),
}));
vi.mock("./account-remote-hosts", async (importOriginal) => ({ ...(await importOriginal<typeof import("./account-remote-hosts")>()), deleteAccountRemoteHost: mocks.deleteAccountRemoteHost }));
vi.mock("./bridge", () => ({ aoBridge: { remotes: { remove: mocks.remove, list: mocks.list } } }));
vi.mock("./host-clients", () => ({ disconnectHost: mocks.disconnectHost }));
vi.mock("../hooks/useRemoteHosts", () => ({ requestRemoteHostsRefresh: mocks.refresh }));

import { AccountHostSyncError } from "./account-remote-hosts";
import { removeRemoteHost } from "./remote-host-removal";

const host = { hostId: "h_dead", url: "https://dead.example.test" };
const order = () => [mocks.deleteAccountRemoteHost, mocks.remove, mocks.disconnectHost, mocks.refresh]
	.filter((fn) => fn.mock.calls.length > 0)
	.sort((a, b) => a.mock.invocationCallOrder[0] - b.mock.invocationCallOrder[0]);

beforeEach(() => { vi.clearAllMocks(); });

it("takes the host off the account before forgetting it here, so the account sync cannot bring it back", async () => {
	await removeRemoteHost(host, "https://cloud.example.test");
	expect(mocks.deleteAccountRemoteHost).toHaveBeenCalledWith("https://cloud.example.test", "h_dead");
	expect(mocks.remove).toHaveBeenCalledWith("https://dead.example.test");
	expect(mocks.disconnectHost).toHaveBeenCalledWith("h_dead");
	expect(order()).toEqual([mocks.deleteAccountRemoteHost, mocks.remove, mocks.disconnectHost, mocks.refresh]);
});

it("still forgets the host here when the account no longer lists it", async () => {
	mocks.deleteAccountRemoteHost.mockRejectedValueOnce(new AccountHostSyncError("Orchestrator Cloud host sync failed (404).", 404));
	await removeRemoteHost(host, "https://cloud.example.test");
	expect(mocks.remove).toHaveBeenCalledWith("https://dead.example.test");
	expect(mocks.refresh).toHaveBeenCalledOnce();
});

it("keeps the host here when the account refuses the removal, so nothing reappears unexplained", async () => {
	mocks.deleteAccountRemoteHost.mockRejectedValueOnce(new AccountHostSyncError("Orchestrator Cloud host sync failed (503).", 503));
	await expect(removeRemoteHost(host, "https://cloud.example.test")).rejects.toThrow("(503)");
	expect(mocks.remove).not.toHaveBeenCalled();
	expect(mocks.refresh).not.toHaveBeenCalled();
});

it("finishes when an account sync already forgot the host here", async () => {
	mocks.remove.mockRejectedValueOnce(new Error("Error invoking remote method 'remotes:remove': Error: Host does not belong to this account."));
	await removeRemoteHost(host, "https://cloud.example.test");
	expect(mocks.disconnectHost).toHaveBeenCalledWith("h_dead");
	expect(mocks.refresh).toHaveBeenCalledOnce();
});

it("surfaces any other failure to forget the host here", async () => {
	mocks.remove.mockRejectedValueOnce(new Error("disk full"));
	await expect(removeRemoteHost(host, "https://cloud.example.test")).rejects.toThrow("disk full");
	expect(mocks.refresh).not.toHaveBeenCalled();
});

it("only forgets the host here without an account directory, or for a host saved before host IDs", async () => {
	await removeRemoteHost(host, "");
	await removeRemoteHost({ hostId: "", url: "https://legacy.example.test" }, "https://cloud.example.test");
	expect(mocks.deleteAccountRemoteHost).not.toHaveBeenCalled();
	expect(mocks.remove).toHaveBeenCalledTimes(2);
	expect(mocks.disconnectHost).toHaveBeenCalledOnce();
});

it("removes a host a sync moved to a new address while the dialog was open", async () => {
	mocks.remove.mockRejectedValueOnce(new Error("Error invoking remote method 'remotes:remove': Error: Host does not belong to this account."));
	mocks.list.mockResolvedValueOnce([{ hostId: "h_dead", url: "https://moved.example.test" }]);
	await removeRemoteHost(host, "https://cloud.example.test");
	expect(mocks.remove).toHaveBeenNthCalledWith(2, "https://moved.example.test");
	expect(mocks.refresh).toHaveBeenCalledOnce();
});

it("surfaces the refusal when the host is still saved at that same address", async () => {
	mocks.remove.mockRejectedValueOnce(new Error("Host does not belong to this account."));
	mocks.list.mockResolvedValueOnce([{ hostId: "h_dead", url: "https://dead.example.test" }]);
	await expect(removeRemoteHost(host, "https://cloud.example.test")).rejects.toThrow("does not belong");
	expect(mocks.refresh).not.toHaveBeenCalled();
});
