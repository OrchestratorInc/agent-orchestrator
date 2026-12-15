import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { afterEach, expect, it, vi } from "vitest";
import { captureApiErrorToSentry, captureExceptionToSentry, captureOnboardingFailureToSentry } from "./sentry";
import { noteOnboardingPagesFinished, resetOnboardingFlowForTests, setOnboardingTourStep, setOnboardingWindowOpen } from "./onboarding-flow";
import { SAFE_APP_ASSET, safeSentryFunctionName } from "../../shared/sentry-config";

const capture = vi.hoisted(() => vi.fn());
vi.mock("./bridge", () => ({ aoBridge: { telemetry: { capture } } }));

afterEach(() => {
	vi.clearAllMocks();
	resetOnboardingFlowForTests();
});

it("keeps real component names and built route assets without accepting arbitrary function text", () => {
	expect(safeSentryFunctionName("ChatWorkspace", "renderer_frame")).toBe("ChatWorkspace");
	expect(safeSentryFunctionName("loadProject", "renderer_frame")).toBe("renderer_frame");
	expect(safeSentryFunctionName("privateUserText", "renderer_frame")).toBe("renderer_frame");
	expect(SAFE_APP_ASSET.test("assets/_shell.index-RzpjvxTk.js")).toBe(true);
	expect(SAFE_APP_ASSET.test("assets/_shell.host._hostId.project._projectId_.session._sessionId-BjAotn5p.js")).toBe(true);
	expect(SAFE_APP_ASSET.test("assets/../private-user-text.js")).toBe(false);
});

it("keeps typed daemon 503 errors as breadcrumbs while reporting untyped 503s", () => {
	captureApiErrorToSentry("GET /api/v1/projects", "http_5xx", 503, "WORKSPACE_GIT_BUSY");
	expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "breadcrumb" }));
	captureApiErrorToSentry("GET /api/v1/projects", "http_5xx", 503);
	expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "message" }));
});

it("classifies unhandled renderer errors as sampled nonfatal errors", () => {
	captureExceptionToSentry(new TypeError("private"), { unhandled: true });
	expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "exception", level: "error" }));
	captureExceptionToSentry(new TypeError("private"), { category: "render_crash", unhandled: true });
	expect(capture).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "exception", level: "fatal" }));
});

it("sends only safe renderer stack frames and a standard exception type through the bridge", () => {
	const error = new TypeError("resume agent ai-sports-coach-113");
	error.stack = [
		"TypeError: resume agent ai-sports-coach-113",
		"    at ChatWorkspace (app://renderer/assets/app-A1B2C3D4.js:42:7)",
		"    at loadState (file:///Users/alice/private-repo/state.ts:4:2)",
		"    at SessionView (http://localhost:5173/src/View.tsx:13:4)",
		"    at private-repo (app://renderer/assets/app-A1B2C3D4.js:25:3)",
		"    at a (app://renderer/assets/_shell-A1B2C3D4.js:26:3)",
	].join("\n");
	captureExceptionToSentry(error, { category: "render_crash" });
	expect(capture).toHaveBeenCalledWith(expect.objectContaining({
		kind: "exception",
		exception: { type: "TypeError", frames: [{ function: "renderer_frame", filename: "assets/_shell-A1B2C3D4.js", lineno: 26, colno: 3 }, { function: "renderer_frame", filename: "assets/app-A1B2C3D4.js", lineno: 25, colno: 3 }, { function: "SessionView", lineno: 13, colno: 4 }, { function: "ChatWorkspace", filename: "assets/app-A1B2C3D4.js", lineno: 42, colno: 7 }] },
	}));
	expect(JSON.stringify(capture.mock.calls[0]?.[0].exception)).not.toMatch(/private-repo|\/Users\/alice|app:\/\/|localhost/);
});

it("sends the caller's stack with an API error and an onboarding failure", () => {
	const loadSessions = new Function("captureApi", "captureOnboarding", [
		"return function loadSessions() {",
		"captureApi(\"GET /api/v1/sessions/:id\", \"http_5xx\", 500, \"INTERNAL_ERROR\");",
		"captureOnboarding(\"agent_install\", \"install_failed\", \"opencode\");",
		"};",
		"//# sourceURL=app://renderer/assets/sessions-A1B2C3D4.js",
	].join("\n"))(captureApiErrorToSentry, captureOnboardingFailureToSentry) as () => void;
	loadSessions();
	const [api, onboarding] = capture.mock.calls.map((call) => call[0]);
	const caller = (lineno: number) => ({ type: "Error", frames: [{ function: "renderer_frame", filename: "assets/sessions-A1B2C3D4.js", lineno, colno: 1 }] });
	expect(api).toMatchObject({ kind: "message", exception: caller(4) });
	expect(onboarding).toMatchObject({ kind: "message", exception: caller(5) });
});

it("keeps anonymous minified frames and their chunk debug IDs", () => {
	const debugId = "8a1f4c2e-1b3d-4e5f-9a6b-7c8d9e0f1a2b";
	(globalThis as { _sentryDebugIds?: Record<string, string> })._sentryDebugIds = {
		"Error\n    at app://renderer/assets/useSessionWorkspaceFiles-BjAotn5p.js:1:12": debugId,
		"Error\n    at file:///Users/alice/private.js:1:1": "11111111-1111-4111-8111-111111111111",
	};
	try {
		const error = new TypeError("private");
		error.stack = [
			"TypeError: private",
			"    at app://renderer/assets/useSessionWorkspaceFiles-BjAotn5p.js:123:45",
			"    at async privateUserText (app://renderer/assets/index-RzpjvxTk.js:7:8)",
			"    at file:///Users/alice/private.js:1:1",
		].join("\n");
		captureExceptionToSentry(error);
		expect(capture.mock.calls[0]?.[0].exception.frames).toEqual([
			{ function: "renderer_frame", filename: "assets/index-RzpjvxTk.js", lineno: 7, colno: 8 },
			{ function: "renderer_frame", filename: "assets/useSessionWorkspaceFiles-BjAotn5p.js", lineno: 123, colno: 45, debug_id: debugId },
		]);
		expect(JSON.stringify(capture.mock.calls[0]?.[0])).not.toMatch(/privateUserText|alice|11111111/);
	} finally {
		delete (globalThis as { _sentryDebugIds?: Record<string, string> })._sentryDebugIds;
	}
});

it("uses the browser location and error type when no error object or stack is available", () => {
	const event = new ErrorEvent("error", {
		message: "Uncaught TypeError: Cannot read properties of undefined (reading 'id')",
		filename: "app://renderer/assets/index-A1B2C3D4.js?private=query",
		lineno: 42,
		colno: 9,
	});
	captureExceptionToSentry(undefined, { category: "renderer_exception", code: "WINDOW_ERROR" }, event);
	expect(capture).toHaveBeenCalledWith(expect.objectContaining({
		message: event.message,
		exception: { type: "TypeError", frames: [{ function: "renderer_frame", filename: "assets/index-A1B2C3D4.js", lineno: 42, colno: 9 }] },
	}));
});

it("reports a broken onboarding action as an error titled by action and reason", () => {
	captureOnboardingFailureToSentry("gh_install", "install_failed", "gh");
	expect(capture).toHaveBeenCalledWith({
		kind: "message",
		message: "Onboarding action failed",
		level: "error",
		tags: { platform: "desktop", category: "onboarding", code: "gh_install:install_failed", severity: "P1", owner: "ours", flow: "onboarding", target: "gh" },
		exception: { type: "Error", frames: [] },
	});
	captureOnboardingFailureToSentry("cloud_sign_in", "request_failed");
	expect(capture.mock.calls.at(-1)?.[0].tags).not.toHaveProperty("target");
});

it("tags a failed onboarding install with its cause", () => {
	captureOnboardingFailureToSentry("agent_install", "install_failed", "codex", "npm_missing");
	expect(capture.mock.calls.at(-1)?.[0].tags).toMatchObject({ code: "agent_install:install_failed", target: "codex", cause: "npm_missing" });
	// Only an install failure has one.
	captureOnboardingFailureToSentry("agent_install", "lost_contact", "codex", "npm_missing");
	expect(capture.mock.calls.at(-1)?.[0].tags).not.toHaveProperty("cause");
});

it("tags a failed onboarding install with the method it ran", () => {
	captureOnboardingFailureToSentry("agent_install", "install_failed", "opencode", "network", "winget");
	expect(capture.mock.calls.at(-1)?.[0].tags).toMatchObject({ code: "agent_install:install_failed", target: "opencode", cause: "network", install_method: "winget" });
	captureOnboardingFailureToSentry("agent_install", "interrupted", "codex", undefined, "npm");
	expect(capture.mock.calls.at(-1)?.[0].tags).toMatchObject({ code: "agent_install:interrupted", install_method: "npm" });
	captureOnboardingFailureToSentry("gh_install", "install_failed", "gh");
	expect(capture.mock.calls.at(-1)?.[0].tags).not.toHaveProperty("install_method");
});

it("does not report onboarding setup states", () => {
	for (const reason of ["not_signed_in", "unsupported", "documentation"] as const) captureOnboardingFailureToSentry("agent_sign_in", reason);
	expect(capture).not.toHaveBeenCalled();
});

it("sends the failing route and status as tags, since main only keeps short operation names", () => {
	captureApiErrorToSentry("GET /api/v1/sessions/:id", "http_5xx", 500);
	expect(capture.mock.calls.at(-1)?.[0].tags).toMatchObject({ route: "GET /api/v1/sessions/:id", http_status: "500" });
	captureApiErrorToSentry(`GET /api/v1/${"x".repeat(200)}`, "http_5xx", 500);
	expect(capture.mock.calls.at(-1)?.[0].tags).not.toHaveProperty("route");
});

it("tags an API error with the daemon request id's suffix so Sentry can link it to the daemon's event", () => {
	captureApiErrorToSentry("GET /api/v1/sessions/:id", "http_5xx", 500, undefined, "my-laptop.local/AbCdEf1234-000042");
	expect(capture.mock.calls.at(-1)?.[0].tags).toMatchObject({ request_id: "AbCdEf1234-000042" });
	captureApiErrorToSentry("GET /api/v1/sessions/:id", "http_5xx", 500, undefined, "../etc/passwd");
	expect(capture.mock.calls.at(-1)?.[0].tags).not.toHaveProperty("request_id");
});

it("labels an uncaught window error or rejection with a closed-list class, and nothing else", () => {
	captureExceptionToSentry(new TypeError("Cannot read properties of undefined (reading 'x')"), { category: "renderer_exception", code: "WINDOW_ERROR" });
	expect(capture.mock.calls.at(-1)?.[0].tags).toMatchObject({ error_class: "null_property" });
	captureExceptionToSentry(new TypeError("private"), { category: "render_crash" });
	expect(capture.mock.calls.at(-1)?.[0].tags).not.toHaveProperty("error_class");
});

it("tags every capture with the onboarding flow while the first-run window shows, and none once it closes", () => {
	setOnboardingWindowOpen(true);
	captureExceptionToSentry(new TypeError("private"), { category: "render_crash" });
	captureApiErrorToSentry("GET /api/v1/projects", "http_5xx", 500);
	expect(capture.mock.calls.map((call) => call[0].tags.flow)).toEqual(["onboarding", "onboarding"]);
	setOnboardingWindowOpen(false);
	captureExceptionToSentry(new TypeError("private"), { category: "render_crash" });
	expect(capture.mock.calls.at(-1)?.[0].tags).not.toHaveProperty("flow");
});

it("tags the tour only in the launch whose onboarding pages finished", () => {
	// A tour restored on a later launch, left showing until dismissed.
	setOnboardingTourStep("tour_project");
	captureExceptionToSentry(new TypeError("private"), { category: "render_crash" });
	expect(capture.mock.calls.at(-1)?.[0].tags).not.toHaveProperty("flow");
	noteOnboardingPagesFinished();
	captureExceptionToSentry(new TypeError("private"), { category: "render_crash" });
	expect(capture.mock.calls.at(-1)?.[0].tags).toMatchObject({ flow: "onboarding" });
	setOnboardingTourStep(undefined);
	captureExceptionToSentry(new TypeError("private"), { category: "render_crash" });
	expect(capture.mock.calls.at(-1)?.[0].tags).not.toHaveProperty("flow");
});

it("forwards a cause code and drops overlong text at the IPC boundary", () => {
	captureExceptionToSentry(new Error("x".repeat(4097), {
		cause: new AoError("WORKSPACE_NO_READY_REPOS", "No resolved repositories"),
	}), { category: "renderer_exception", code: "WINDOW_ERROR" });
	expect(capture).toHaveBeenCalledWith(expect.objectContaining({
		message: "",
		tags: expect.objectContaining({ error_code: "WORKSPACE_NO_READY_REPOS", code: "WINDOW_ERROR" }),
	}));
});

it("forwards every app frame and bounds cyclic and deep causes", () => {
 const error = new Error("private");
 error.stack = "Error\n" + Array.from({length: 20}, (_, i) => ` at app://renderer/assets/app-abcdefgh.js:${i+1}:1`).join("\n");
 const cause = new TypeError("private cause");
 Object.assign(error, { cause });
 captureExceptionToSentry(error, { unhandled: true });
 expect(capture.mock.calls.at(-1)?.[0].exception.frames).toHaveLength(20);
 expect(capture.mock.calls.at(-1)?.[0].exception.causes).toHaveLength(1);
 Object.assign(cause, { cause: error });
 captureExceptionToSentry(error, { unhandled: true });
 expect(capture.mock.calls.at(-1)?.[0].exception.causes.length).toBeLessThanOrEqual(5);
 let deep = new Error("root");
 for (let i = 0; i < 10; i++) deep = Object.assign(new Error("outer"), { cause: deep });
 captureExceptionToSentry(deep, { unhandled: true });
 expect(capture.mock.calls.at(-1)?.[0].exception.causes).toHaveLength(5);
});

it.each(["no_error_object", "no_stack", "no_app_frames"])("records frame loss: %s", (reason) => {
 const error = reason === "no_error_object" ? "private" : new Error("private");
 if (error instanceof Error) error.stack = reason === "no_stack" ? "" : "Error\n at chrome-extension://private/x.js:1:1";
 captureExceptionToSentry(error, { unhandled: true });
 expect(capture.mock.calls.at(-1)?.[0].tags.frame_loss).toBe(reason);
});

// AO-ELECTRON-NA ("Missing queryFn") throws inside TanStack Query, so its
// stack names no app code. The failing query's key root says which query it was.
it("tags a query failure with a safe query key root and drops anything else", () => {
 captureExceptionToSentry(new Error("Missing queryFn"), { operation: "query", queryKey: "session" });
 expect(capture.mock.calls.at(-1)?.[0].tags.query_key).toBe("session");
 captureExceptionToSentry(new Error("Missing queryFn"), { operation: "query", queryKey: "/Users/someone/private" });
 expect(capture.mock.calls.at(-1)?.[0].tags.query_key).toBeUndefined();
});
