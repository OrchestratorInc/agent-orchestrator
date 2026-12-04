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

import { registerCloudPush } from "./push";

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
