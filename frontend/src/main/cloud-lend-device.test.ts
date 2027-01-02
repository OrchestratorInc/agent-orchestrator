// @vitest-environment node
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CLOUD_LEND_FILE, createCloudLendDevice, type CloudLendDeviceDeps } from "./cloud-lend-device";

async function setup(overrides: Partial<CloudLendDeviceDeps> = {}) {
	const dir = await mkdtemp(path.join(os.tmpdir(), "cloud-lend-"));
	let account: string | null = "user-1";
	const request = vi.fn(async (_method: string, _path: string, body: unknown) => ({
		status: 201, body: JSON.stringify({ deviceId: (body as { deviceId: string }).deviceId, token: `aold_${"x".repeat(43)}`, createdAt: "now" }),
	}));
	const deps: CloudLendDeviceDeps = {
		dataDir: () => dir,
		encrypt: (text) => Buffer.from(`enc:${text}`),
		decrypt: (data) => data.toString().replace(/^enc:/, ""),
		account: async () => account,
		request,
		name: () => "Work MacBook",
		platform: () => "macos",
		...overrides,
	};
	return { dir, deps, request, device: createCloudLendDevice(deps), signIn: (next: string | null) => { account = next; } };
}

describe("cloud lend device", () => {
	it("starts with every row off and registers when the screen row goes on", async () => {
		const { dir, device, request } = await setup();
		expect(await device.status()).toEqual({ screen: false, signedIn: true });
		expect(await device.device()).toBeNull();

		await device.setScreen(true);
		const deviceId = (await device.load()).deviceId;
		expect(request).toHaveBeenCalledWith("POST", "/api/cloud/v1/me/lend/devices", { deviceId, name: "Work MacBook", platform: "macos" });
		expect(await device.device()).toEqual({ deviceId, token: `aold_${"x".repeat(43)}` });
		expect(device.rows()).toEqual({ screen: true, browser: false });

		const file = path.join(dir, CLOUD_LEND_FILE);
		const text = await readFile(file, "utf8");
		expect(text).not.toContain("aold_");
		expect((await stat(file)).mode & 0o777).toBe(0o600);

		// Off keeps the registration; on again doesn't register twice.
		await device.setScreen(false);
		await device.setScreen(true);
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("keeps the token for the account that registered it", async () => {
		const { device, request, signIn } = await setup();
		await device.setScreen(true);
		signIn("user-2");
		expect(await device.device()).toBeNull();
		await device.setScreen(true);
		expect(request).toHaveBeenCalledTimes(2);
		signIn(null);
		expect(await device.status()).toEqual({ screen: false, signedIn: false });
		await expect(device.setScreen(true)).rejects.toMatchObject({ code: "CLOUD_LEND_SIGNED_OUT" });
	});

	it("says when the key can't be read, and makes a new one only when switched on again", async () => {
		const { deps, device, request } = await setup();
		await device.setScreen(true);
		deps.decrypt = () => { throw new Error("keychain changed"); };
		await expect(device.device()).rejects.toMatchObject({ code: "CLOUD_LEND_KEY_UNREADABLE" });
		expect(request).toHaveBeenCalledTimes(1);
		await device.setScreen(false);
		await device.setScreen(true);
		expect(request).toHaveBeenCalledTimes(2);
	});

	it("refuses without a keychain, and when AO Cloud refuses", async () => {
		const noKeychain = await setup({ encrypt: () => null });
		await expect(noKeychain.device.setScreen(true)).rejects.toMatchObject({ code: "CLOUD_LEND_NO_KEYCHAIN" });
		expect(noKeychain.device.rows().screen).toBe(false);

		const refused = await setup({ request: async () => ({ status: 501, body: JSON.stringify({ message: "Local hands is not offered here." }) }) });
		await expect(refused.device.setScreen(true)).rejects.toThrow("Local hands is not offered here.");
	});

	it("saves again after a write failed", async () => {
		const { dir, deps, device } = await setup();
		deps.dataDir = () => path.join(dir, "file", "below");
		await writeFile(path.join(dir, "file"), "");
		await expect(device.setScreen(true)).rejects.toThrow();
		deps.dataDir = () => dir;
		await device.setScreen(true);
		expect(JSON.parse(await readFile(path.join(dir, CLOUD_LEND_FILE), "utf8"))).toMatchObject({ rows: { screen: true } });
	});

	it("stays off when switching off can't be saved, and says the saved switch is still on", async () => {
		const { dir, deps, device } = await setup();
		await device.setScreen(true);
		await writeFile(path.join(dir, "file"), "");
		deps.dataDir = () => path.join(dir, "file", "below");
		await expect(device.setScreen(false)).rejects.toThrow();
		expect(device.rows().screen).toBe(false);
		expect((await device.status()).screen).toBe(true);
	});

	it("ends off when switched off while it was still registering", async () => {
		let answer: (value: { status: number; body: string }) => void = () => undefined;
		const request = vi.fn(() => new Promise<{ status: number; body: string }>((resolve) => { answer = resolve; }));
		const { device } = await setup({ request });
		const on = device.setScreen(true);
		const off = device.setScreen(false);
		await vi.waitFor(() => expect(request).toHaveBeenCalled());
		answer({ status: 201, body: JSON.stringify({ token: "aold_x" }) });
		await Promise.all([on, off]);
		expect(device.rows().screen).toBe(false);
		expect((await device.status()).screen).toBe(false);
	});

	it("forgets a revoked token and switches the row off", async () => {
		const { device, deps } = await setup();
		await device.setScreen(true);
		const deviceId = (await device.load()).deviceId;
		await device.forget();
		expect(await device.device()).toBeNull();
		expect(device.rows().screen).toBe(false);
		// A new instance reads the same device ID back from the file.
		const again = createCloudLendDevice(deps);
		expect((await again.load()).deviceId).toBe(deviceId);
	});
});
