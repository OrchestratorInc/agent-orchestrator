// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() } }));
const { tokenMock } = vi.hoisted(() => ({ tokenMock: vi.fn() }));
vi.mock("./cloud-auth", () => ({ getCloudAccessToken: tokenMock }));

import { createCloudCpProxy } from "./cloud-cp-proxy";
import { listShareLinks } from "./cloud-share";

// A network failure as fetch gives it: made inside undici or Chromium's
// network stack, so its stack names no app code.
function networkFailure(name: "TypeError" | "Error", message: string, code: string): Error {
	const error = name === "TypeError" ? new TypeError(message, { cause: { code } }) : new Error(message);
	error.stack = `${name}: ${message}\n    at node:internal/deps/undici/undici:13510:13\n    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)`;
	return error;
}

function expectRethrownFromAppCode(thrown: unknown, original: Error, file: string): void {
	expect(thrown).toBeInstanceOf(Error);
	const error = thrown as Error;
	expect(error.name).toBe(original.name);
	expect(error.message).toBe(original.message);
	expect(error.cause).toBe(original);
	expect(error.stack).toContain(file);
}

beforeEach(() => {
	tokenMock.mockReset();
	tokenMock.mockResolvedValue("token-1");
});

// AO-ELECTRON-4N, 4H, 4P, 4K, 7W and C0 reached Sentry with only the capture
// path's frames: fetch's own error names no app code. It now leaves AO's
// fetch call with that call in its stack, its message and cause unchanged.
describe("network failures keep the app frame that made the request", () => {
	const controlPlaneUrl = async () => "https://cp.example.com";
	const init = { baseUrl: "https://cp.example.com", path: "/api/cloud/v1/me", method: "GET" };

	it("cloudCp:request when fetch rejects", async () => {
		const original = networkFailure("TypeError", "fetch failed", "EADDRNOTAVAIL");
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: (async () => { throw original; }) as typeof fetch });
		expectRethrownFromAppCode(await proxy.request(init).catch((error: unknown) => error), original, "cloud-cp-proxy");
	});

	it("cloudCp:request when the response body fails mid-read", async () => {
		const original = networkFailure("TypeError", "terminated", "UND_ERR_SOCKET");
		const response = { status: 200, headers: new Headers(), text: async () => { throw original; } } as unknown as Response;
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: (async () => response) as typeof fetch });
		expectRethrownFromAppCode(await proxy.request(init).catch((error: unknown) => error), original, "cloud-cp-proxy");
	});

	it("cloudShare:list when Chromium's fetch rejects", async () => {
		const original = networkFailure("Error", "net::ERR_CONNECTION_CLOSED", "");
		const api = { getToken: async () => "token-1", fetch: async () => { throw original; } };
		expectRethrownFromAppCode(await listShareLinks(api, "https://cp.test").catch((error: unknown) => error), original, "cloud-share");
	});

	it("leaves an error that already names app code as it is", async () => {
		const own = new TypeError("fetch failed");
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: (async () => { throw own; }) as typeof fetch });
		expect(await proxy.request(init).catch((error: unknown) => error)).toBe(own);
	});
});
