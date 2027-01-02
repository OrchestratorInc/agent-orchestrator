import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Android's browser sign-in: a Custom Tab the app can't watch. Coming back to
// the app without the redirect (the tab closed, minimized, or the person
// switched apps) must be reported so the page can offer the code sign-in,
// while the listener keeps waiting in case the browser still finishes.

const native = vi.hoisted(() => {
	let resolveCallback: ((target: string) => void) | undefined;
	return {
		start: vi.fn(async (port: number) => port || 40123),
		waitForCallback: vi.fn(() => new Promise<string>((resolve) => { resolveCallback = resolve; })),
		stop: vi.fn(),
		deliver(target: string) { resolveCallback?.(target); },
	};
});
const appState = vi.hoisted(() => {
	const listeners = new Set<(state: string) => void>();
	return {
		currentState: "active",
		addEventListener: vi.fn((_event: string, listener: (state: string) => void) => {
			listeners.add(listener);
			return { remove: () => listeners.delete(listener) };
		}),
		emit(state: string) { this.currentState = state; for (const listener of [...listeners]) listener(state); },
		get size() { return listeners.size; },
	};
});

vi.mock("expo-application", () => ({ applicationId: "aoagents.dev" }));
vi.mock("expo-web-browser", () => ({ openAuthSessionAsync: vi.fn(), openBrowserAsync: vi.fn(async () => ({ type: "opened" })), dismissAuthSession: vi.fn() }));
vi.mock("react-native", () => ({ NativeModules: { AOOAuthLoopback: native }, Platform: { OS: "android" }, AppState: appState }));

import { prepareBrowserSignIn } from "./browserSignIn";

const login = { state: "s1", authorizeUrl: "https://auth.openai.com/oauth/authorize?state=s1" };

beforeEach(() => { vi.useFakeTimers(); appState.currentState = "active"; });
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

async function started(onReturnWithoutCallback = vi.fn()) {
	const session = await prepareBrowserSignIn<typeof login>(0, "/callback");
	const code = session.run(login, { onReturnWithoutCallback });
	// Tests that cancel without awaiting it still settle it quietly.
	code.catch(() => undefined);
	await vi.advanceTimersByTimeAsync(0);
	return { session, code, onReturnWithoutCallback };
}

it("reports coming back to the app without the redirect, and keeps listening", async () => {
	const { code, onReturnWithoutCallback } = await started();
	appState.emit("background");
	appState.emit("active");
	await vi.advanceTimersByTimeAsync(1_500);
	expect(onReturnWithoutCallback).toHaveBeenCalledTimes(1);
	expect(native.stop).not.toHaveBeenCalled();

	// The browser still finishes afterwards: the sign-in completes.
	native.deliver("/callback?code=c1&state=s1");
	await expect(code).resolves.toBe("c1");
	expect(appState.size).toBe(0);
});

it("does not report a return that the redirect itself caused", async () => {
	const { code, onReturnWithoutCallback } = await started();
	appState.emit("background");
	// The listener answers the redirect, then Chrome hands back to the app.
	native.deliver("/callback?code=c1&state=s1");
	appState.emit("active");
	await vi.advanceTimersByTimeAsync(5_000);
	await expect(code).resolves.toBe("c1");
	expect(onReturnWithoutCallback).not.toHaveBeenCalled();
});

it("does not report when the callback lands just after the app comes back", async () => {
	const { code, onReturnWithoutCallback } = await started();
	appState.emit("background");
	appState.emit("active");
	await vi.advanceTimersByTimeAsync(300);
	native.deliver("/callback?code=c1&state=s1");
	await vi.advanceTimersByTimeAsync(5_000);
	await expect(code).resolves.toBe("c1");
	expect(onReturnWithoutCallback).not.toHaveBeenCalled();
});

it("ignores becoming active without having left the app", async () => {
	const { session, onReturnWithoutCallback } = await started();
	appState.emit("active");
	await vi.advanceTimersByTimeAsync(5_000);
	expect(onReturnWithoutCallback).not.toHaveBeenCalled();
	session.cancel();
});

it("reports each return, so reopening the browser and coming back again offers the code again", async () => {
	const { session, onReturnWithoutCallback } = await started();
	for (let round = 0; round < 2; round++) {
		appState.emit("background");
		appState.emit("active");
		await vi.advanceTimersByTimeAsync(1_500);
	}
	expect(onReturnWithoutCallback).toHaveBeenCalledTimes(2);
	session.cancel();
});

it("stops watching once the sign-in is cancelled", async () => {
	const { session, code, onReturnWithoutCallback } = await started();
	appState.emit("background");
	session.cancel();
	await expect(code).rejects.toMatchObject({ name: "AbortError" });
	appState.emit("active");
	await vi.advanceTimersByTimeAsync(5_000);
	expect(onReturnWithoutCallback).not.toHaveBeenCalled();
	expect(appState.size).toBe(0);
});

it("hands back the code only once the app is in the foreground again, since Android blocks a backgrounded app's network", async () => {
	const { code } = await started();
	appState.emit("background");
	native.deliver("/callback?code=c1&state=s1");
	let settled = false;
	void code.then(() => { settled = true; });
	await vi.advanceTimersByTimeAsync(500);
	expect(settled).toBe(false);
	appState.emit("active");
	await expect(code).resolves.toBe("c1");
});

it("does not wait for the foreground forever", async () => {
	const { code } = await started();
	appState.emit("background");
	native.deliver("/callback?code=c1&state=s1");
	await vi.advanceTimersByTimeAsync(10_000);
	await expect(code).resolves.toBe("c1");
	expect(appState.size).toBe(0);
});

it("a cancel while waiting for the foreground ends the sign-in", async () => {
	const { session, code } = await started();
	appState.emit("background");
	native.deliver("/callback?code=c1&state=s1");
	await vi.advanceTimersByTimeAsync(0);
	session.cancel();
	await expect(code).rejects.toMatchObject({ name: "AbortError" });
});
