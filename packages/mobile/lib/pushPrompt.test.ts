import { beforeEach, describe, expect, it, vi } from "vitest";

type Permission = { status: string; canAskAgain: boolean; granted: boolean };
const state = vi.hoisted(() => ({
	stored: new Map<string, string>(),
	platform: { OS: "android" },
	permission: { status: "denied", canAskAgain: true, granted: false } as Permission,
	answer: { status: "denied", canAskAgain: true, granted: false } as Permission,
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: async (key: string) => state.stored.get(key) ?? null,
		setItem: async (key: string, value: string) => { state.stored.set(key, value); },
		removeItem: async (key: string) => { state.stored.delete(key); },
	},
}));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {} }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: { eas: { projectId: "test-project" } } } } }));
vi.mock("expo-device", () => ({ isDevice: true }));
vi.mock("expo-notifications", () => ({
	AndroidImportance: { HIGH: 4, DEFAULT: 3 },
	setNotificationChannelAsync: async () => {},
	getPermissionsAsync: async () => state.permission,
	requestPermissionsAsync: async () => (state.permission = state.answer),
}));
vi.mock("react-native", () => ({ Platform: state.platform, Linking: { openSettings: () => {} } }));
vi.mock("./installId", () => ({ getInstallId: async () => "phone-install-id" }));
vi.mock("./api", () => ({ ApiError: class ApiError extends Error {} }));

let push: typeof import("./push");
const launchApp = async () => {
	vi.resetModules();
	push = await import("./push");
};

const refused = { status: "denied", canAskAgain: true, granted: false };

beforeEach(async () => {
	state.stored.clear();
	state.platform.OS = "android";
	state.permission = refused;
	state.answer = refused;
	await launchApp();
});

describe("shouldOfferPushPrompt", () => {
	// Android 13+ answers "denied, can ask again" on a new install, so onboarding
	// skipped its notification page there.
	it("offers on a new Android install, which reads as denied before it was asked", async () => {
		expect(await push.shouldOfferPushPrompt()).toBe(true);
	});

	it.each([
		["onboarding or the first task", () => push.askForPushPermission()],
		["another registration", () => push.expoPushToken({ ask: true })],
	])("does not offer again on Android once refused from %s", async (_from, ask) => {
		await ask();
		expect(await push.shouldOfferPushPrompt()).toBe(false);
		await launchApp();
		expect(await push.shouldOfferPushPrompt()).toBe(false);
	});

	it("does not offer when Android can no longer ask", async () => {
		state.permission = { status: "denied", canAskAgain: false, granted: false };
		expect(await push.shouldOfferPushPrompt()).toBe(false);
	});

	it("keeps trusting iOS, where denied means refused", async () => {
		state.platform.OS = "ios";
		expect(await push.shouldOfferPushPrompt()).toBe(false);
		state.permission = { status: "undetermined", canAskAgain: true, granted: false };
		expect(await push.shouldOfferPushPrompt()).toBe(true);
	});
});
