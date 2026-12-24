import AsyncStorage from "@react-native-async-storage/async-storage";
import { setMobileSentryConsent } from "../sentry";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	construct: vi.fn(),
	isDevice: true,
	installId: "ins_phone",
	client: { capture: vi.fn(), register: vi.fn(), reset: vi.fn(), unregister: vi.fn(), optIn: vi.fn(), optOut: vi.fn() },
}));
vi.mock("posthog-react-native", () => ({ default: class { constructor() { mocks.construct(); return mocks.client; } } }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) } }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1.2.3" } } }));
vi.mock("expo-device", () => ({ get isDevice() { return mocks.isDevice; }, totalMemory: null }));
vi.mock("expo-crypto", () => ({ digestStringAsync: vi.fn(async () => "a".repeat(64)), CryptoDigestAlgorithm: { SHA256: "SHA-256" } }));
vi.mock("expo-updates", () => ({ isEnabled: false }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("../api", () => ({ getTelemetryIdentity: vi.fn() }));
vi.mock("../installId", () => ({ cachedInstallId: () => mocks.installId, installIdCreatedThisLaunch: false, primeInstallId: vi.fn(async () => "ins_phone") }));
vi.mock("../sentry", () => ({ setMobileDaemonVersions: vi.fn(), setMobileSentryConsent: vi.fn(), setMobileSentryPairedInstallId: vi.fn() }));

beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	mocks.isDevice = true;
	vi.useFakeTimers();
	vi.stubGlobal("__DEV__", false);
	vi.stubEnv("EXPO_PUBLIC_POSTHOG_KEY", "");
	vi.stubEnv("EXPO_PUBLIC_AO_OFFICIAL_BUILD", "");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("creates no SDK client and sends nothing from a source build", async () => {
	const { initMobileTelemetry } = await import("./runtime");
	expect(initMobileTelemetry()).toBeNull();
	expect(mocks.construct).not.toHaveBeenCalled();
	expect(mocks.client.capture).not.toHaveBeenCalled();
});
it("creates no SDK client in development even with release credentials", async () => {
	vi.stubGlobal("__DEV__", true);
	vi.stubEnv("EXPO_PUBLIC_POSTHOG_KEY", "phc_test");
	vi.stubEnv("EXPO_PUBLIC_AO_OFFICIAL_BUILD", "true");
	const { initMobileTelemetry } = await import("./runtime");
	expect(initMobileTelemetry()).toBeNull();
	expect(mocks.construct).not.toHaveBeenCalled();
});
it("sends release events with the official stamp", async () => {
	vi.stubEnv("EXPO_PUBLIC_POSTHOG_KEY", "phc_test");
	vi.stubEnv("EXPO_PUBLIC_AO_OFFICIAL_BUILD", "true");
	const { initMobileTelemetry, loadMobileOptOut } = await import("./runtime");
	const telemetry = initMobileTelemetry();
	await loadMobileOptOut();
	expect(mocks.construct).toHaveBeenCalledOnce();
	expect(mocks.client.register).toHaveBeenCalledWith(expect.objectContaining({ official_build: true }));
	const { MOBILE_EVENTS } = await import("./events");
	expect(telemetry?.capture(MOBILE_EVENTS.active)).toBe(true);
	expect(mocks.client.capture).toHaveBeenCalled();
});

it("sends journey steps only from the sampled phones, and the rest from every phone", async () => {
	vi.stubEnv("EXPO_PUBLIC_POSTHOG_KEY", "phc_test");
	vi.stubEnv("EXPO_PUBLIC_AO_OFFICIAL_BUILD", "true");
	const { inJourneySample } = await import("./journeys");
	const ids = Array.from({ length: 50 }, (_, i) => `ins_${i}`);
	const eventsFrom = async (installId: string) => {
		vi.resetModules();
		mocks.client.capture.mockClear();
		mocks.installId = installId;
		const { initMobileTelemetry, loadMobileOptOut } = await import("./runtime");
		initMobileTelemetry();
		await loadMobileOptOut();
		const { uiUsage } = await import("./uiUsageRegistry");
		uiUsage()!.setForeground(true);
		uiUsage()!.setRoute("board");
		await vi.advanceTimersByTimeAsync(2_000);
		uiUsage()!.setRoute("projects");
		return mocks.client.capture.mock.calls.map(([event]) => event);
	};
	const sampled = await eventsFrom(ids.find((id) => inJourneySample(id))!);
	expect(sampled).toEqual(expect.arrayContaining(["mobile.journeys.step_taken", "mobile.surfaces.viewed"]));
	const others = await eventsFrom(ids.find((id) => !inJourneySample(id))!);
	expect(others).toContain("mobile.surfaces.viewed");
	expect(others).not.toContain("mobile.journeys.step_taken");
	mocks.installId = "ins_phone";
});

it("does not initialize an exporter on a simulator", async () => {
	vi.stubEnv("EXPO_PUBLIC_POSTHOG_KEY", "phc_test");
	vi.stubEnv("EXPO_PUBLIC_AO_OFFICIAL_BUILD", "true");
	mocks.isDevice = false;
	const { initMobileTelemetry } = await import("./runtime");
	expect(initMobileTelemetry()).toBeNull();
	expect(mocks.construct).not.toHaveBeenCalled();
	vi.restoreAllMocks();
});


it.each([false, true])("restores crash reporting consent without PostHog (opted out: %s)", async (optedOut) => {
	vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(optedOut ? "1" : null);
	const { initMobileTelemetry, loadMobileOptOut, mobileErrorReportingEnabled } = await import("./runtime");
	expect(initMobileTelemetry()).toBeNull();
	expect(mobileErrorReportingEnabled()).toBe(true);
	await loadMobileOptOut();
	expect(setMobileSentryConsent).toHaveBeenCalledWith(!optedOut);
	expect(mocks.construct).not.toHaveBeenCalled();
});

it("retains the development opt-out for crash reporting", async () => {
	vi.stubGlobal("__DEV__", true);
	const { loadMobileOptOut, mobileErrorReportingEnabled } = await import("./runtime");
	expect(mobileErrorReportingEnabled()).toBe(false);
	await loadMobileOptOut();
	expect(setMobileSentryConsent).not.toHaveBeenCalled();
});
