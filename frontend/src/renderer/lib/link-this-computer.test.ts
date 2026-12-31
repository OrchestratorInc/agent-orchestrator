// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";

// AO Cloud's directory and the daemon's token are faked; the order between
// them is what is tested: nothing may move the machine's account token to an
// account that would then refuse to list it.
const fake = vi.hoisted(() => ({
	directory: { hosts: [] as Array<{ hostId: string; label?: string }>, fixedAddresses: true, hostKeys: true },
	calls: [] as string[],
}));
vi.mock("./account-remote-hosts", async (original) => ({
	...(await original<typeof import("./account-remote-hosts")>()),
	readAccountHostDirectory: vi.fn(async () => { fake.calls.push("directory"); return fake.directory; }),
	saveAccountRemoteHost: vi.fn(async () => { fake.calls.push("save"); }),
}));
vi.mock("./api-client", () => ({
	apiClient: { POST: vi.fn(async () => { fake.calls.push("token"); return { data: { hostId: "h_this", token: "0f".repeat(32), hostKey: "k".repeat(43) } }; }) },
	apiErrorMessage: () => "failed",
}));
vi.mock("./bridge", () => ({ aoBridge: { remotes: { computerName: async () => "Mac" } } }));

import { saveAccountRemoteHost } from "./account-remote-hosts";
import { apiClient } from "./api-client";
import { linkThisComputer, signOutWithoutLinking } from "./link-this-computer";

const link = (options?: { url?: string; ifListed?: boolean; signal?: AbortSignal }) => linkThisComputer("https://cp.example.test", "user_01", "h_this", "pw", options);

beforeEach(() => {
	fake.directory = { hosts: [], fixedAddresses: true, hostKeys: true };
	fake.calls.length = 0;
});

it("links at the fixed address when AO Cloud gives one", async () => {
	expect(await link()).toEqual({ hostId: "h_this", added: true });
	expect(fake.calls).toEqual(["directory", "token", "save"]);
	// The listing carries the machine's host key, only where AO Cloud takes it.
	expect(saveAccountRemoteHost).toHaveBeenLastCalledWith("https://cp.example.test", "user_01", expect.objectContaining({ hostKey: "k".repeat(43) }));
	fake.directory.hostKeys = false;
	await link();
	expect(saveAccountRemoteHost).toHaveBeenLastCalledWith("https://cp.example.test", "user_01", expect.objectContaining({ hostKey: undefined }));
	fake.directory.hostKeys = true;
	// Linked again, it was already listed.
	fake.directory.hosts = [{ hostId: "h_this" }];
	expect(await link()).toEqual({ hostId: "h_this", added: false });
});

it("issues no token for an address-free link AO Cloud would refuse", async () => {
	fake.directory.fixedAddresses = false;
	expect(await link()).toEqual({ hostId: "", added: false });
	expect(fake.calls).toEqual(["directory"]);
	// With the tunnel's address it links.
	expect((await link({ url: "https://quiet-river.trycloudflare.com:443" })).hostId).toBe("h_this");
});

it("links only a listed computer when asked to", async () => {
	expect((await link({ ifListed: true })).hostId).toBe("");
	expect(fake.calls).toEqual(["directory"]);
	fake.directory.hosts = [{ hostId: "h_this" }];
	expect((await link({ ifListed: true })).hostId).toBe("h_this");
});

it("preserves HTTP status when account-token issuance fails", async () => {
	(apiClient.POST as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
		error: { error: "forbidden", code: "REMOTE_HOST_ACCOUNT_TOKEN", message: "connection password required" },
		response: { status: 403 } as Response,
	});
	let caught: unknown;
	try {
		await link();
	} catch (err) {
		caught = err;
	}
	expect(caught).toBeInstanceOf(Error);
	expect((caught as { status?: number }).status).toBe(403);
	expect((caught as { cause?: { error?: string; code?: string } }).cause).toEqual({
		error: "forbidden",
		code: "REMOTE_HOST_ACCOUNT_TOKEN",
		message: "connection password required",
	});
});

it("keeps the name the account gave a listed computer, and names a new one after the computer", async () => {
	await link();
	expect(saveAccountRemoteHost).toHaveBeenLastCalledWith("https://cp.example.test", "user_01", expect.objectContaining({ label: "Mac" }));
	fake.directory.hosts = [{ hostId: "h_this", label: "Studio Mac" }];
	await link({ ifListed: true });
	expect(saveAccountRemoteHost).toHaveBeenLastCalledWith("https://cp.example.test", "user_01", expect.objectContaining({ label: "Studio Mac" }));
});

it("an aborted link moves no token and saves no listing", async () => {
	const controller = new AbortController();
	controller.abort();
	await expect(link({ signal: controller.signal })).rejects.toThrow();
	expect(fake.calls).toEqual(["directory"]);
	// Aborted after the token issue, it still saves nothing.
	fake.calls.length = 0;
	const late = new AbortController();
	vi.mocked(apiClient.POST).mockImplementationOnce(async () => {
		fake.calls.push("token");
		late.abort();
		return { data: { hostId: "h_this", token: "0f".repeat(32), hostKey: "k".repeat(43) } } as never;
	});
	await expect(link({ signal: late.signal })).rejects.toThrow();
	expect(fake.calls).toEqual(["directory", "token"]);
});

it("stores no account token once its account signed out while it was linking", async () => {
	let finish = (_error?: Error) => {};
	const signOut = () => signOutWithoutLinking(() => new Promise<void>((resolve, reject) => { finish = (error) => (error ? reject(error) : resolve()); }));

	const signedOut = signOut();
	const late = link();
	await vi.waitFor(() => expect(fake.calls).toEqual(["directory"]));
	finish();
	await signedOut;
	await expect(late).rejects.toThrow("signed out");
	expect(fake.calls).toEqual(["directory"]);

	const failed = signOut();
	const kept = link();
	await vi.waitFor(() => expect(fake.calls).toEqual(["directory", "directory"]));
	finish(new Error("offline"));
	await expect(failed).rejects.toThrow("offline");
	expect(await kept).toEqual({ hostId: "h_this", added: true });
});

it("a sign-out unlinks only after a token request already running has settled", async () => {
	let answer = () => {};
	vi.mocked(apiClient.POST).mockImplementationOnce((async () => {
		await new Promise<void>((resolve) => { answer = resolve; });
		fake.calls.push("token");
		return { data: { hostId: "h_this", token: "0f".repeat(32) } };
	}) as never);
	const posts = vi.mocked(apiClient.POST).mock.calls.length;
	const linking = link();
	await vi.waitFor(() => expect(vi.mocked(apiClient.POST).mock.calls.length).toBe(posts + 1));
	const signedOut = signOutWithoutLinking(async () => { fake.calls.push("unlink"); });
	await new Promise((resolve) => setTimeout(resolve));
	answer();
	await Promise.all([linking, signedOut]);
	expect(fake.calls.filter((call) => call !== "save")).toEqual(["directory", "token", "unlink"]);
});
