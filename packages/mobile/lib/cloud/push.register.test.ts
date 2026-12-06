import { beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ installId: undefined as undefined | (() => Promise<string>), mutedHosts: [] as string[] }));
vi.mock("../notificationPreferences", () => ({
	loadNotificationPreferences: async () => {},
	notificationPreferences: () => ({ mutedKinds: [], mutedHosts: fixtures.mutedHosts }),
}));
vi.mock("expo-device", () => ({ deviceName: "Lab phone" }));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("../push", () => ({ expoPushToken: async () => "ExponentPushToken[lab]" }));
vi.mock("../installId", () => ({ getInstallId: () => fixtures.installId!() }));

import { CloudError } from "./errors";
import { registerCloudPush, registerCloudPushUntilTaken, type CloudPushResult } from "./push";

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

beforeEach(() => { fixtures.installId = async () => "install-1"; fixtures.mutedHosts = []; });

it("says the registration is sent just before the PUT goes", async () => {
	const order: string[] = [];
	const putPushDevice = vi.fn(async () => { order.push("put"); });
	await expect(registerCloudPush({ putPushDevice } as never, { ask: false, sending: () => order.push("sending") })).resolves.toEqual({ ok: true });
	expect(order).toEqual(["sending", "put"]);
});

// Sign-out waits without a deadline only for a PUT that was sent: an install id
// still on its way is not that, and a sign-out meanwhile stops the registration.
it("is not sent while its install id is on the way, and a sign-out meanwhile stops it", async () => {
	let giveId!: (id: string) => void;
	fixtures.installId = () => new Promise((resolve) => { giveId = resolve; });
	const putPushDevice = vi.fn(async () => {});
	const sending = vi.fn();
	let signedOut = false;
	const result = registerCloudPush({ putPushDevice } as never, { ask: false, cancelled: () => signedOut, sending });
	await flush();
	expect(sending).not.toHaveBeenCalled();
	signedOut = true;
	giveId("install-1");
	await expect(result).resolves.toEqual({ ok: false, reason: "unavailable" });
	expect(putPushDevice).not.toHaveBeenCalled();
	expect(sending).not.toHaveBeenCalled();
});

// Orchestrator Cloud muted in the phone's settings: the control plane pushes
// everything to a registered phone, so the phone is removed instead.
it("removes the phone from Orchestrator Cloud while Cloud is muted", async () => {
	fixtures.mutedHosts = ["orchestrator-cloud"];
	const putPushDevice = vi.fn(async () => {});
	const deletePushDevice = vi.fn(async () => {});
	await expect(registerCloudPush({ putPushDevice, deletePushDevice } as never, { ask: false })).resolves.toEqual({ ok: false, reason: "muted" });
	expect(putPushDevice).not.toHaveBeenCalled();
	expect(deletePushDevice).toHaveBeenCalledWith("install-1");
});

// A removal that failed leaves Cloud pushing, so it is not reported as muted.
it("reports a Cloud mute the control plane didn't take as failed", async () => {
	fixtures.mutedHosts = ["orchestrator-cloud"];
	const deletePushDevice = vi.fn(async () => { throw new CloudError("unavailable", { status: 503 }); });
	await expect(registerCloudPush({ putPushDevice: vi.fn(), deletePushDevice } as never, { ask: false })).resolves.toEqual({ ok: false, reason: "failed" });
	expect(deletePushDevice).toHaveBeenCalledWith("install-1");
});

it("tries a choice Cloud didn't take again until it does", async () => {
	const results: CloudPushResult[] = [{ ok: false, reason: "failed" }, { ok: false, reason: "failed" }, { ok: false, reason: "muted" }];
	const register = vi.fn(async () => results.shift()!);
	const waits: number[] = [];
	await expect(registerCloudPushUntilTaken(register, { cancelled: () => false, delays: [5, 15, 60], wait: async (ms) => { waits.push(ms); } }))
		.resolves.toEqual({ ok: false, reason: "muted" });
	expect(register).toHaveBeenCalledTimes(3);
	expect(waits).toEqual([5, 15]);
});

it("stops trying once cancelled, or when the delays run out", async () => {
	const failed: CloudPushResult = { ok: false, reason: "failed" };
	let cancelled = false;
	const register = vi.fn(async () => failed);
	await registerCloudPushUntilTaken(register, { cancelled: () => cancelled, delays: [5, 5, 5], wait: async () => { cancelled = true; } });
	expect(register).toHaveBeenCalledTimes(1);

	const again = vi.fn(async () => failed);
	await expect(registerCloudPushUntilTaken(again, { cancelled: () => false, delays: [1, 1], wait: async () => {} })).resolves.toEqual(failed);
	expect(again).toHaveBeenCalledTimes(3);
});

it("does not retry what can't be fixed by trying again", async () => {
	const register = vi.fn(async (): Promise<CloudPushResult> => ({ ok: false, reason: "unsupported-server" }));
	await registerCloudPushUntilTaken(register, { cancelled: () => false, delays: [1], wait: async () => {} });
	expect(register).toHaveBeenCalledTimes(1);
});
