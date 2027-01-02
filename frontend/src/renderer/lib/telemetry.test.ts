import { describe, expect, it, vi } from "vitest";
import { PostHog } from "posthog-js/dist/module.full.no-external";
import { autocapturePropertiesForElement } from "posthog-js/lib/src/autocapture";
import {
	automationPromptLengthBucket,
	buildPostHogConfig,
	resumePostHogAfterOptIn,
	stopPostHogForOptOut,
	buildTelemetryContext,
	clearCheckUpdateFailures,
	clearUpdateFailures,
	isDeniedEvent,
	postHogEventName,
	reserveCapture,
	reserveDailyActiveCapture,
	claimUpdateFailure,
	reserveRouteViewCapture,
	routeSurface,
	sanitizePostHogEvent,
	sanitizeReplayRequestName,
	sanitizeRendererExceptionProperties,
	sanitizeRendererProperties,

	startDailyActiveHeartbeat,
	withTelemetryContext,
	releaseChannelFrom,
	setDisabledEventsForTest,
	versionChannelFrom,
} from "./telemetry";
import { ORCHESTRATOR_SPAWN_SOURCES } from "./orchestrator-spawn-sources";

function memoryStorage(initial: Record<string, string> = {}) {
	const values = new Map(Object.entries(initial));
	return {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => {
			values.set(key, value);
		},
	};
}

describe("telemetry sanitizers", () => {
	it("keeps no properties on the retired first-run prompt events", async () => {
		// No longer sent since #7767; any properties they carried are dropped.
		expect(await sanitizeRendererProperties("ao.onboarding.first_run_experiment_exposed", { variant: "prompt", path: "/private/repo" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.onboarding.first_run_prompt_action", { action: "clone", url: "https://private/repo" })).toEqual({});
	});
	it("keeps the v2 aliases for api errors and the session summary", () => {
		expect(postHogEventName("ao.requests.failed")).toBe("ao.requests.failed");
		expect(postHogEventName("ao.renderer.session_management_summary")).toBe("ao.v2.renderer.session_management_summary");
	});

	it("keeps one updater streak until download and reports the previous UTC day once", () => {
		const storage = memoryStorage();
		const failure = { phase: "download", error_category: "network", to_version: "2.0.0" };
		const day = Date.parse("2026-10-20T00:00:00.000Z");
		expect(claimUpdateFailure(storage, failure, day).emit).toBe(true);
		expect(claimUpdateFailure(storage, failure, day + 60_000).emit).toBe(false);
		expect(claimUpdateFailure(storage, { ...failure, error_category: "signature" }, day + 120_000).emit).toBe(true);
		clearUpdateFailures(storage, "2.0.0");
		expect(claimUpdateFailure(storage, failure, day + 180_000).emit).toBe(true);
		const nextDay = claimUpdateFailure(storage, failure, day + 86_400_000);
		expect(nextDay.emit).toBe(true);
		expect(nextDay.daily).toMatchObject({ report: "daily", day: "2026-10-20" });
		expect(nextDay.dailies).toEqual([expect.objectContaining({ day: "2026-10-20", failure_count: 4 })]);
		expect(claimUpdateFailure(storage, failure, day + 86_400_000 + 60_000).emit).toBe(false);
		const check = { phase: "check", error_category: "network" };
		const later = day + 2 * 86_400_000;
		expect(claimUpdateFailure(storage, check, later).emit).toBe(true);
		clearCheckUpdateFailures(storage);
		expect(claimUpdateFailure(storage, check, later).streak).toBe(true);
	});

	it("keeps an unsent updater day when the next day also rolls over", () => {
		const storage = memoryStorage();
		const failure = { phase: "download", error_category: "network", to_version: "2.0.0" };
		const monday = Date.parse("2026-10-19T12:00:00.000Z");
		claimUpdateFailure(storage, failure, monday);
		const raw = storage.getItem("ao.telemetry.updateFailures.v1");
		const parked = JSON.parse(raw ?? "{}") as { pendingDays?: unknown };
		parked.pendingDays = [{ day: "2026-10-19", failure_count: 3 }];
		storage.setItem("ao.telemetry.updateFailures.v1", JSON.stringify({
			...JSON.parse(raw ?? "{}"),
			day: "2026-10-21",
			dayCount: 0,
			pendingDays: [
				{ day: "2026-10-19", failure_count: 3 },
				{ day: "2026-10-20", failure_count: 2 },
			],
		}));
		const wednesday = claimUpdateFailure(storage, failure, monday + 2 * 86_400_000);
		expect(wednesday.dailies?.map((day) => day.day)).toEqual(["2026-10-19", "2026-10-20"]);
		wednesday.ackDaily("2026-10-19");
		wednesday.rollback();
		const restored = JSON.parse(storage.getItem("ao.telemetry.updateFailures.v1") ?? "{}") as {
			pendingDays?: Array<{ day: string }>;
		};
		expect(restored.pendingDays?.map((pending) => pending.day)).toEqual(["2026-10-20"]);
	});
	it("allows only the fixed session management summary schema", async () => {
		const safe = await sanitizeRendererProperties("ao.renderer.session_management_summary", {
			measurement_schema_version: 1,
			window_id: "123e4567-e89b-12d3-a456-426614174000",
			worker_active_seconds: 42,
			manual_worker_open_count: 3,
			flush_reason: "interval",
			session_id: "must-not-leave",
		});
		expect(safe).toEqual({
			measurement_schema_version: 1,
			window_id: "123e4567-e89b-12d3-a456-426614174000",
			worker_active_seconds: 42,
			manual_worker_open_count: 3,
			flush_reason: "interval",
		});
	});

	it("allows only the closed onboarding step vocabulary", async () => {
		for (const event of ["ao.onboarding.step_viewed", "ao.onboarding.step_completed", "ao.onboarding.step_abandoned"]) {
			// step_index is derived from the step (onboarding-telemetry-schema.ts), never passed through.
			expect(await sanitizeRendererProperties(event, { step: "github_auth", step_index: 99, email: "a@b.co", path: "/Users/x" })).toEqual({
				step: "github_auth",
				step_index: 4,
			});
			expect(await sanitizeRendererProperties(event, { step: "/Users/x/secret" })).toEqual({});
		}
	});

	it("exports the session management summary under the v2 name", () => {
		expect(postHogEventName("ao.renderer.session_management_summary")).toBe(
			"ao.v2.renderer.session_management_summary",
		);
	});

	it("isolates anonymous AO installation identity from persisted PostHog person state", () => {
		const config = buildPostHogConfig("ins_stable-install-id");

		expect(config.persistence).toBe("memory");
		expect(config.person_profiles).toBe("identified_only");
		expect(config.capture_performance).toBe(false);
		expect(config.bootstrap).toEqual({
			distinctID: "ins_stable-install-id",
			isIdentifiedID: false,
		});
	});

	// The daemon enforces the same list on its own sink, but renderer events go
	// straight to PostHog, so the policy has to be honoured here too or the kill
	// switch only covers half the producers.
	it("honours the supervisor deny list, by either internal or exported name", () => {
		expect(isDeniedEvent("ao.app.active", ["ao.app.active"])).toBe(true);
		expect(isDeniedEvent("ao.app.active", ["ao.app.active"])).toBe(true);
		expect(isDeniedEvent("ao.app.active", ["  AO.V2.APP.ACTIVE  "])).toBe(true);
		expect(isDeniedEvent("ao.routes.viewed", ["ao.renderer.*"])).toBe(true);
		expect(isDeniedEvent("ao.requests.failed", ["ao.v2.renderer.api_error"])).toBe(true);
		expect(isDeniedEvent("ao.updates.failed", ["ao.renderer.update_failed"])).toBe(true);
		expect(isDeniedEvent("ao.updates.failed", ["ao.requests.failed"])).toBe(false);
		expect(isDeniedEvent("$exception", ["$exception"])).toBe(true);

		expect(isDeniedEvent("ao.session.spawned", ["ao.renderer.*"])).toBe(false);
		expect(isDeniedEvent("ao.app.active", [])).toBe(false);
		// A bare "*" must not silence everything by accident.
		expect(isDeniedEvent("ao.app.active", ["", "  ", "*"])).toBe(false);
	});

	it("keeps setup signals and bounded inventory details", async () => {
		expect(await sanitizeRendererProperties("ao.agents.missing", { reason: "none_installed", path: "/private/bin" })).toEqual({ reason: "none_installed" });
		expect(await sanitizeRendererProperties("ao.agents.install_clicked", { agent: "codex", method: "/private/bin" })).toEqual({ agent: "codex" });
		expect(await sanitizeRendererProperties("ao.renderer.agents_available", { installed_count: 2, supported_count: 4, path: "/private/bin" })).toEqual({ installed_count: 2, supported_count: 4 });
	});

	it("allowlists only enum-like fields on update events", async () => {
		const safe = await sanitizeRendererProperties("ao.updates.failed", {
			to_version: "0.11.2",
			error_category: "network",
			phase: "download",
			trigger: "automatic",
			// Must be dropped: raw updater text can carry feed URLs and local paths.
			message: "EACCES /Users/someone/Library/Caches/ao-updater",
			stack: "at Object.<anonymous>",
		});
		expect(safe).toEqual({
			to_version: "0.11.2",
			error_category: "network",
			phase: "download",
			trigger: "automatic",
		});

		// An unrecognized phase is not passed through as-is.
		const bogus = await sanitizeRendererProperties("ao.updates.failed", { phase: "sideload" });
		expect(bogus.phase).toBeUndefined();
	});

	it("retains bounded update transfer observations and drops untrusted values", async () => {
		const observation = {
			differential_eligible: true, transfer_mode: "differential", fallback: true,
			transferred_bytes: 12345, target_bytes: 99999,
		};
		expect(await sanitizeRendererProperties("ao.updates.downloaded", observation)).toEqual(observation);
		expect(await sanitizeRendererProperties("ao.updates.failed", {
			differential_eligible: "true", transfer_mode: "https://secret", fallback: 1,
			transferred_bytes: -1, target_bytes: Infinity, url: "https://secret",
		})).toEqual({});
	});

	it.each(["agent", "terminal", "github", "discord", "email"])("reports a support submission to %s with only the destination and outcome", async (destination) => {
		const safe = await sanitizeRendererProperties("ao.renderer.support_submitted", {
			destination,
			outcome: "succeeded",
			// Everything the dialog collects is passed in deliberately: the user's own
			// bug report, and the diagnostics block that carries machine state.
			summary: "crashes when I open my repo",
			details: "stack trace from /Users/me/work/secret-client",
			diagnostics: { platform: "darwin", appVersion: "0.11.2" },
		});
		expect(safe).toEqual({ destination, outcome: "succeeded" });
	});

	it("reports chat import counts and agents without titles, paths or ids", async () => {
		expect(await sanitizeRendererProperties("ao.session_imports.offer_shown", { surface: "onboarding", project_id: "p1" })).toEqual({ surface: "onboarding" });
		expect(await sanitizeRendererProperties("ao.session_imports.scan_completed", {
			outcome: "succeeded",
			candidate_count: 42,
			duration_ms: 1234.6,
			paths: ["/Users/me/work/secret-client"],
		})).toEqual({ outcome: "succeeded", candidate_count: 42, duration_ms: 1235 });
		expect(await sanitizeRendererProperties("ao.session_imports.completed", {
			source: "project_offer",
			created_count: 3,
			existing_count: 1,
			failed_count: 0,
			folder_count: 2,
			agents: "claude-code,codex,secret-client,../etc/passwd,My Chat",
			titles: ["fix the billing bug"],
			folders: ["/Users/me/work/secret-client"],
		})).toEqual({ source: "project_offer", created_count: 3, existing_count: 1, failed_count: 0, folder_count: 2, agents: "claude-code,codex" });
		expect(await sanitizeRendererProperties("ao.session_imports.first_opened", {
			agent: "codex",
			outcome: "failed",
			error_code: "CHAT_RESUME_FAILED",
			duration_ms: 21_500,
			error: "resume failed in /Users/me/work/secret-client",
			session_id: "s-123",
		})).toEqual({ agent: "codex", outcome: "failed", error_code: "CHAT_RESUME_FAILED", duration_ms: 21_500 });
	});

	it("drops chat import values outside their vocabularies", async () => {
		expect(await sanitizeRendererProperties("ao.session_imports.offer_shown", { surface: "sidebar" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.session_imports.scan_completed", { outcome: "partial", candidate_count: -1 })).toEqual({});
		expect(await sanitizeRendererProperties("ao.session_imports.completed", { source: "cli", agents: "Not An Agent" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.session_imports.first_opened", {
			agent: "secret-client",
			outcome: "crashed",
			error_code: "resume failed: exit 1",
		})).toEqual({});
	});

	it("drops an unrecognised support destination rather than forwarding it", async () => {
		const safe = await sanitizeRendererProperties("ao.renderer.support_submitted", {
			destination: "mailto:founder@example.com",
			outcome: "failed",
		});
		expect(safe).toEqual({ outcome: "failed" });
	});

	it("reports the support open with no properties at all", async () => {
		const safe = await sanitizeRendererProperties("ao.support.opened", {
			summary: "everything is broken",
		});
		expect(safe).toEqual({});
	});

	it("reports the session auto-review switch with only its direction", async () => {
		const safe = await sanitizeRendererProperties("ao.renderer.review_auto_review_toggled", {
			enabled: true,
			// Must be dropped: the session's id and the title the user typed.
			session_id: "sess-1",
			session_name: "fix the login bug",
		});
		expect(safe).toEqual({ enabled: true });
	});

	it("reports the mobile connect open with only the bridge state", async () => {
		const safe = await sanitizeRendererProperties("ao.mobile.connect_opened", {
			bridge_enabled: true,
			// Everything the QR encodes is in scope for leaking here, so it is all
			// passed in deliberately and must all be dropped.
			host: "192.168.1.20",
			port: 3011,
			password: "hunter2secret",
		});
		expect(safe).toEqual({ bridge_enabled: true });
	});

	it("reports the bridge toggle without the pairing payload", async () => {
		const safe = await sanitizeRendererProperties("ao.mobile.bridge_toggled", {
			enabled: true,
			outcome: "succeeded",
			password: "hunter2secret",
			host: "192.168.1.20",
		});
		expect(safe).toEqual({ enabled: true, outcome: "succeeded" });
	});

	it("drops an unrecognised toggle outcome rather than forwarding it", async () => {
		const safe = await sanitizeRendererProperties("ao.mobile.bridge_toggled", {
			enabled: false,
			outcome: "kind-of-worked",
		});
		expect(safe).toEqual({ enabled: false });
	});

	it("disables every billable PostHog product AO does not consume", () => {
		const config = buildPostHogConfig("ins_stable-install-id");

		// Feature flags load (experiments); AO ships no surveys.
		// Left out so an in-session opt-out can turn flags off through set_config.
		expect(config).not.toHaveProperty("advanced_disable_flags");
		expect(config.disable_surveys).toBe(true);
		expect(config.capture_dead_clicks).toBe(false);
		expect(config.capture_pageview).toBe(false);
		expect(config.capture_exceptions).toBe(false);
		expect(config.capture_performance).toBe(false);
		// No window-wide scroll listener measuring scroll depth for pageviews AO never sends.
		expect(config.disable_scroll_properties).toBe(true);
	});

	it("does not autocapture clicks and configures replay safely while defaulting it off", () => {
		const config = buildPostHogConfig("ins_stable-install-id");

		expect(config.autocapture).toBe(false);
		expect(config.rageclick).toBe(false);
		expect(config.mask_all_text).toBe(true);
		expect(config.mask_all_element_attributes).toBe(true);

		expect(config.disable_session_recording).toBe(true);
		expect(config.enable_recording_console_log).toBe(false);
		expect(config.session_recording).toMatchObject({
			sampleRate: 0.1,
			maskAllInputs: true,
			maskTextSelector: "*",
			maskAllElementAttributes: true,
			recordHeaders: false,
			recordBody: false,
			recordCrossOriginIframes: false,
			captureCanvas: { recordCanvas: false },
		});
	});

	it.each([true, false])("never sends a clicked link's URL through autocapture (chain as string: %s)", (elementsChainAsString) => {
		const link = document.createElement("a");
		link.href = "https://github.com/acme/private-roadmap/pull/42";
		link.textContent = "private-pr-title";
		document.body.append(link);
		const config = buildPostHogConfig("ins_test");
		const { props } = autocapturePropertiesForElement(link, {
			e: new MouseEvent("click"),
			maskAllElementAttributes: config.mask_all_element_attributes!,
			maskAllText: config.mask_all_text!,
			elementsChainAsString, disableCaptureUrlHashes: true,
		});
		link.remove();
		const send = config.before_send as (event: unknown) => { properties: Record<string, unknown> };
		const captured = send({ event: "$autocapture", properties: props });
		expect(JSON.stringify(captured)).not.toContain("private-");
		expect(JSON.stringify(captured)).not.toContain("acme");
	});

	it("never sends the value of a changed input through autocapture", () => {
		const input = document.createElement("input");
		input.value = "private-typed-value";
		input.setAttribute("value", "private-attribute-value");
		const config = buildPostHogConfig("ins_test");
		const { props } = autocapturePropertiesForElement(input, {
			e: new Event("change"),
			maskAllElementAttributes: config.mask_all_element_attributes!,
			maskAllText: config.mask_all_text!,
			elementsChainAsString: true, disableCaptureUrlHashes: true,
		});
		const send = config.before_send as (event: unknown) => unknown;
		expect(JSON.stringify(send({ event: "$autocapture", properties: props }))).not.toContain("private-");
	});

	it("labels an autocaptured click with the control's data-telemetry-id and nothing else from it", () => {
		const button = document.createElement("button");
		button.setAttribute("data-telemetry-id", "sidebar.home");
		button.setAttribute("title", "private-project-name");
		button.textContent = "private-label";
		const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		button.append(icon);
		const unknown = document.createElement("button");
		unknown.setAttribute("data-telemetry-id", "private-made-up-id");
		const area = document.createElement("div");
		area.setAttribute("data-telemetry-surface", "settings_billing");
		area.append(button);
		const madeUpArea = document.createElement("div");
		madeUpArea.setAttribute("data-telemetry-surface", "private-made-up-area");
		madeUpArea.append(unknown);
		document.body.append(area, madeUpArea);
		const config = buildPostHogConfig("ins_test");
		const send = config.before_send as (event: unknown) => { properties: Record<string, unknown> };
		const captured: { properties: Record<string, unknown> }[] = [];
		// before_send runs inside the click, as it does under the SDK's autocapture.
		const onClick = (e: Event) => {
			const { props } = autocapturePropertiesForElement(e.target as Element, {
				e, maskAllElementAttributes: config.mask_all_element_attributes!, maskAllText: config.mask_all_text!, elementsChainAsString: true, disableCaptureUrlHashes: true,
			});
			captured.push(send({ event: "$autocapture", properties: props }));
		};
		document.addEventListener("click", onClick, true);
		try {
			icon.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			unknown.click();
		} finally {
			document.removeEventListener("click", onClick, true);
			area.remove();
			madeUpArea.remove();
		}
		expect(captured[0].properties.control_id).toBe("sidebar.home");
		expect(captured[0].properties.surface).toBe("settings_billing");
		expect(captured[1].properties.control_id).toBeUndefined();
		expect(captured[1].properties.surface).toBeUndefined();
		expect(JSON.stringify(captured)).not.toContain("private-");
	});

	it("drops SDK-generated events silenced by the kill switch", () => {
		const { before_send } = buildPostHogConfig("ins_stable-install-id");
		const send = before_send as (event: unknown) => unknown;
		setDisabledEventsForTest(["$snapshot", "$autocapture"]);
		try {
			expect(send({ event: "$snapshot", properties: {} })).toBeNull();
			expect(send({ event: "$autocapture", properties: {} })).toBeNull();
			expect(send({ event: "$rageclick", properties: {} })).not.toBeNull();
		} finally {
			setDisabledEventsForTest([]);
		}
	});

	it("emits the stable AO installation id without creating a person profile", () => {
		const client = new PostHog();
		client.init("phc_test", {
			...buildPostHogConfig("ins_stable-install-id"),
			advanced_disable_decide: true,
			advanced_disable_flags: true,
			disable_session_recording: true,
			disable_surveys: true,
		});
		try {
			const captured = client.capture("ao.app.active", withTelemetryContext({ channel: "renderer" }));

			expect(captured?.properties).toMatchObject({
				distinct_id: "ins_stable-install-id",
				$device_id: "ins_stable-install-id",
				$is_identified: false,
				$process_person_profile: false,
			});
		} finally {
			const queue = client._requestQueue as unknown as
				{ _queue: unknown[]; _clearFlushTimeout: () => void } | undefined;
			if (queue) {
				queue._queue.length = 0;
				queue._clearFlushTimeout();
			}
		}
	});

	it("identify aliases the install id into the WorkOS user and sets email once as a person property", () => {
		const events: { event: string; properties: Record<string, unknown>; $set?: Record<string, unknown> }[] = [];
		const client = new PostHog();
		client.init("phc_test", {
			...buildPostHogConfig("ins_stable-install-id"),
			advanced_disable_flags: true,
			disable_session_recording: true,
			disable_surveys: true,
			// Observe what would be sent; nothing leaves the test.
			before_send: (event) => {
				if (event) events.push(event as never);
				return null;
			},
		});
		client.identify("user_01H", { email: "dev@example.com", ao_cloud_user_id: "user_01H", github_login: "octocat" });
		expect(client.get_distinct_id()).toBe("user_01H");
		const identify = events.find((e) => e.event === "$identify");
		expect(identify).toBeTruthy();
		expect(identify!.properties.$anon_distinct_id).toBe("ins_stable-install-id");
		expect(identify!.properties.distinct_id ?? client.get_distinct_id()).toBe("user_01H");
		expect(identify!.$set ?? identify!.properties.$set).toEqual({
			email: "dev@example.com",
			ao_cloud_user_id: "user_01H",
			github_login: "octocat",
		});

		// After identify, ordinary events carry the user and never the email.
		client.capture("ao.support.opened", withTelemetryContext({}));
		const after = events.find((e) => e.event === "ao.support.opened");
		expect(after?.properties).toMatchObject({ distinct_id: "user_01H", $is_identified: true });
		expect(JSON.stringify(after)).not.toContain("dev@example.com");
	});

	it("builds stable AO version context for PostHog events", () => {
		expect(buildTelemetryContext(" 1.2.3-nightly.20260707 ", "linux")).toMatchObject({
			app_version: "1.2.3-nightly.20260707",
			ao_version: "1.2.3-nightly.20260707",
			platform: "linux",
			telemetry_schema_version: 3,
		});
		expect(buildTelemetryContext("", "darwin")).toMatchObject({
			app_version: "unknown",
			ao_version: "unknown",
			platform: "darwin",
			telemetry_schema_version: 3,
		});
	});

	it("stamps the install context with the daemon's property names", () => {
		const context = buildTelemetryContext("1.2.3", "darwin", "stable", {
			arch: "arm64",
			osVersion: "15.1.2",
			installSource: "brew-cask",
			installedAt: "2026-10-20",
			isCi: false,
			isContainer: false,
		});
		expect(context).toMatchObject({
			arch: "arm64",
			$os_version: "15.1.2",
			install_source: "brew-cask",
			installed_at: "2026-10-20",
			is_ci: false,
			is_container: false,
			release_channel: "stable",
			client: "desktop",
		});
		expect(context).not.toHaveProperty("ci_signal");
		expect(buildTelemetryContext("1.2.3", "linux", "unknown", { arch: "x64", installSource: "unknown", isCi: true, isContainer: true })).toMatchObject({
			is_ci: true,
			is_container: true,
		});
		// Without a context (older main process) nothing is invented.
		expect(buildTelemetryContext("1.2.3", "linux")).not.toHaveProperty("install_source");
	});

	it("stamps the shared experiment cohort only when the main process knows it", () => {
		expect(buildTelemetryContext("1.2.3", "darwin", "stable", undefined, 0)).toMatchObject({ experiment_cohort: 0 });
		expect(buildTelemetryContext("1.2.3", "darwin", "stable", undefined, 57)).toMatchObject({ experiment_cohort: 57 });
		expect(buildTelemetryContext("1.2.3", "darwin")).not.toHaveProperty("experiment_cohort");
	});

	it("uses v2 PostHog event names for streams that have noisy legacy producers", () => {
		expect(postHogEventName("ao.app.active")).toBe("ao.app.active");
		expect(postHogEventName("ao.routes.viewed")).toBe("ao.routes.viewed");
		expect(postHogEventName("ao.requests.failed")).toBe("ao.requests.failed");
		expect(postHogEventName("ao.session.spawned")).toBe("ao.session.spawned");
	});

	it("forces renderer events to stay anonymous until an AO Cloud sign-in", () => {
		expect(withTelemetryContext({ $process_person_profile: true })).toMatchObject({
			$process_person_profile: false,
		});
	});

	it("categorizes routes without exporting raw paths", () => {
		expect(routeSurface("/")).toBe("home");
		expect(routeSurface("/settings")).toBe("global_settings");
		expect(routeSurface("/projects/demo")).toBe("project_board");
		expect(routeSurface("/projects/demo/settings")).toBe("project_settings");
		expect(routeSurface("/projects/demo/sessions/demo-1")).toBe("session_detail");
		expect(routeSurface("/automations")).toBe("automations");
		expect(routeSurface("/automations/demo-automation")).toBe("automations");
		expect(routeSurface("/artifacts")).toBe("artifacts");
	});

	it("keeps automation funnel events free of prompt text and raw ids", async () => {
		const props = await sanitizeRendererProperties("ao.renderer.automation_create_succeeded", {
			project_id: "demo-project",
			schedule_preset: "weekly",
			prompt_length_bucket: "m",
			prompt: "review the nightly CI failures in acme/private-repo",
			display_name: "Nightly CI triage",
		});

		expect(Object.keys(props).sort()).toEqual(["project_id_hash", "prompt_length_bucket", "schedule_preset"]);
		expect(props.schedule_preset).toBe("weekly");
		expect(props.prompt_length_bucket).toBe("m");
		expect(props.project_id_hash).toMatch(/^[0-9a-f]{64}$/);
	});

	it("drops automation funnel values outside the closed vocabularies", async () => {
		expect(
			await sanitizeRendererProperties("ao.renderer.automation_create_succeeded", {
				schedule_preset: "FREQ=WEEKLY;BYDAY=MO;BYHOUR=9",
				prompt_length_bucket: "4096",
			}),
		).toEqual({});
		expect(await sanitizeRendererProperties("ao.automations.create_opened", { project_id: "demo-project" })).toEqual({});
	});

	it("bands prompt length in the bytes the daemon counts", () => {
		expect(automationPromptLengthBucket("")).toBe("xs");
		expect(automationPromptLengthBucket("a".repeat(80))).toBe("xs");
		expect(automationPromptLengthBucket("a".repeat(81))).toBe("s");
		expect(automationPromptLengthBucket("a".repeat(240))).toBe("s");
		expect(automationPromptLengthBucket("a".repeat(800))).toBe("m");
		expect(automationPromptLengthBucket("a".repeat(2000))).toBe("l");
		expect(automationPromptLengthBucket("a".repeat(2001))).toBe("xl");
		// Three bytes per character, so 27 of them outrank 27 ASCII ones.
		expect(automationPromptLengthBucket("每天检查持续集成失败并提交修复".repeat(2))).toBe("s");
	});

	it("hashes renderer ids and drops raw route identifiers", async () => {
		const props = await sanitizeRendererProperties("ao.projects.removed", { project_id: "demo-project" });
		expect(props).toHaveProperty("project_id_hash");
		expect(props).not.toHaveProperty("project_id");

		const routeProps = await sanitizeRendererProperties("ao.routes.viewed", {
			surface: "project_board",
			pathname: "/projects/demo",
			search: "?token=secret",
		});
		expect(routeProps).toEqual({ surface: "project_board" });
	});

	it("keeps only the renderer channel on app active events", async () => {
		const props = await sanitizeRendererProperties("ao.app.active", {
			channel: "renderer",
			project_id: "demo-project",
			ip: "203.0.113.10",
			country: "US",
		});

		expect(props).toEqual({ channel: "renderer" });
		expect(await sanitizeRendererProperties("ao.app.active", { channel: "cli" })).toEqual({});
	});

	it("keeps only boolean project-click preference on app lifecycle and click-target events", async () => {
		expect(
			await sanitizeRendererProperties("ao.app.active", {
				channel: "renderer",
				project_click_opens_orchestrator: false,
				project_id: "secret",
			}),
		).toEqual({ channel: "renderer", project_click_opens_orchestrator: false });
		expect(
			await sanitizeRendererProperties("ao.app.active", {
				channel: "renderer",
				project_click_opens_orchestrator: "false",
			}),
		).toEqual({ channel: "renderer" });
		expect(
			await sanitizeRendererProperties("ao.app.loaded", {
				project_click_opens_orchestrator: true,
				project_id: "secret",
			}),
		).toEqual({ project_click_opens_orchestrator: true });
		expect(
			await sanitizeRendererProperties("ao.app.loaded", {
				project_click_opens_orchestrator: "true",
			}),
		).toEqual({});
		expect(
			await sanitizeRendererProperties("ao.projects.click_target_changed", {
				opens_orchestrator: false,
				source: "notice_modal",
				project_id: "secret",
			}),
		).toEqual({ opens_orchestrator: false, source: "notice_modal" });
		expect(
			await sanitizeRendererProperties("ao.projects.click_target_changed", {
				opens_orchestrator: true,
				source: "settings",
			}),
		).toEqual({ opens_orchestrator: true, source: "settings" });
		expect(
			await sanitizeRendererProperties("ao.projects.click_target_changed", {
				opens_orchestrator: "yes",
				source: "cmdk",
			}),
		).toEqual({ source: "cmdk" });
		expect(
			await sanitizeRendererProperties("ao.projects.click_target_changed", {
				opens_orchestrator: true,
				source: "other",
			}),
		).toEqual({ opens_orchestrator: true });
	});

	it("keeps only the boolean and known source of an archive-on-merge change", async () => {
		expect(
			await sanitizeRendererProperties("ao.sessions.archive_on_merge_changed", { enabled: false, source: "notice_modal", project_id: "secret" }),
		).toEqual({ enabled: false, source: "notice_modal" });
		expect(await sanitizeRendererProperties("ao.sessions.archive_on_merge_changed", { enabled: "true", source: "cmdk" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.app.active", { channel: "renderer", archive_on_merge: true })).toEqual({ channel: "renderer", archive_on_merge: true });
		expect(await sanitizeRendererProperties("ao.app.active", { channel: "renderer", archive_on_merge: "true" })).toEqual({ channel: "renderer" });
	});

	it("keeps only known Orchestrator modes and change sources", async () => {
		expect(await sanitizeRendererProperties("ao.app.active", { channel: "renderer", orchestrator_mode: "v2" })).toEqual({ channel: "renderer", orchestrator_mode: "v2" });
		expect(await sanitizeRendererProperties("ao.app.active", { channel: "renderer", orchestrator_mode: "v3" })).toEqual({ channel: "renderer" });
		expect(
			await sanitizeRendererProperties("ao.orchestrators.mode_changed", { from: "v2", to: "v1", source: "settings", project_id: "secret" }),
		).toEqual({ from: "v2", to: "v1", source: "settings" });
		expect(await sanitizeRendererProperties("ao.orchestrators.mode_changed", { from: "x", to: 2, source: "cmdk" })).toEqual({});
		expect(
			await sanitizeRendererProperties("ao.orchestrators.v2_intro_action", { action: "turn_on", opened_from: "offer", project_id: "secret" }),
		).toEqual({ action: "turn_on", opened_from: "offer" });
	});

	it("keeps only bounded session-state fallback diagnostics", async () => {
		expect(
			await sanitizeRendererProperties("ao.renderer.session_state_unknown", {
				field: "status",
				reason: "unrecognized",
				raw_value: "future-backend-state",
				session_id: "private-session-id",
			}),
		).toEqual({ field: "status", reason: "unrecognized" });
	});

	it("strips exception details down to coarse metadata", async () => {
		const props = await sanitizeRendererExceptionProperties(new TypeError("local path /tmp/private"), {
			source: "window-error",
			operation: "project_add",
			unhandled: true,
			project_id: "demo-project",
			component_stack: "App > Shell",
		});
		expect(props).toMatchObject({
			error_name: "TypeError",
			source: "window-error",
			operation: "project_add",
			unhandled: true,
		});
		expect(props).toHaveProperty("project_id_hash");
		expect(props).not.toHaveProperty("project_id");
		expect(props).not.toHaveProperty("component_stack");
	});

	it("sanitizes exception step context", async () => {
		const props = await sanitizeRendererExceptionProperties(new Error("boom"), {
			source: "orchestrator-open",
			operation: "open_orchestrator",
			surface: "session_detail",
			project_id: "demo-project",
		});
		expect(props).toMatchObject({
			source: "orchestrator-open",
			operation: "open_orchestrator",
			surface: "session_detail",
		});
		expect(props).toHaveProperty("project_id_hash");
	});

	it("redacts local urls and filesystem paths from outgoing PostHog payloads", () => {
		const event = sanitizePostHogEvent({
			event: "$exception",
			properties: {
				$current_url: "app://renderer/index.html?token=secret",
				$initial_current_url: "file:///Users/alice/private/index.html",
				$referrer: "https://app.localhost:5173/private?token=secret",
				message:
					"failed to fetch http://localhost:3037/api/v1/projects?token=secret from app://renderer/index.html?token=secret and open /Users/alice/reverb/file.txt",
				$exception_list: [
					{
						type: "TypeError",
						value:
							"failed to load /home/alice/.config/reverb/settings.json via http://127.0.0.1:3037/api/v1/projects?token=secret",
						stacktrace: {
							frames: [
								{ filename: "file:///Users/alice/reverb/dist/main.js" },
								{ filename: "http://[::1]:3037/api/v1/projects?token=secret" },
							],
						},
					},
				],
			},
		});
		const props = event.properties as Record<string, unknown>;
		expect(props.$current_url).toBe("[redacted-local-url]");
		expect(props.$initial_current_url).toBe("[redacted-local-url]");
		expect(props.$referrer).toBe("[redacted-local-url]");
		expect(props.message).toBe(
			"failed to fetch [redacted-local-url] from [redacted-local-url] and open [redacted-local-path]",
		);
		const exceptionList = props.$exception_list as Array<Record<string, unknown>>;
		expect(exceptionList[0].value).toBe("failed to load [redacted-local-path] via [redacted-local-url]");
		expect((exceptionList[0].stacktrace as { frames: Array<{ filename: string }> }).frames[0].filename).toBe(
			"[redacted-local-url]",
		);
		expect((exceptionList[0].stacktrace as { frames: Array<{ filename: string }> }).frames[1].filename).toBe(
			"[redacted-local-url]",
		);
	});

	it("keeps the event's Date timestamp while still redacting nested paths and local urls", () => {
		const timestamp = new Date("2026-11-25T09:00:00.000Z");
		const event = sanitizePostHogEvent({
			event: "$identify",
			timestamp,
			properties: {
				$current_url: "app://renderer/index.html#/projects/private",
				nested: { path: "open /Users/alice/private/plan.md", urls: ["http://localhost:3037/api?token=secret"] },
			},
		});
		expect(event.timestamp).toBe(timestamp);
		expect(JSON.parse(JSON.stringify(event)).timestamp).toBe("2026-11-25T09:00:00.000Z");
		const props = event.properties as Record<string, unknown>;
		expect(props.$current_url).toBe("[redacted-local-url]");
		expect(props.nested).toEqual({ path: "open [redacted-local-path]", urls: ["[redacted-local-url]"] });
		// Other class instances are still rebuilt from their own values, so a URL
		// object never reaches the wire through its toJSON href.
		expect(JSON.stringify(sanitizePostHogEvent({ properties: { link: new URL("file:///Users/alice/x") } }))).not.toContain("alice");
	});

	it("redacts replay request names before they leave the renderer", () => {
		expect(sanitizeReplayRequestName("file:///Users/alice/private/index.html?token=secret")).toBe(
			"[redacted-local-url]",
		);
		expect(sanitizeReplayRequestName("http://[::1]:3037/api/v1/projects?token=secret")).toBe("[redacted-local-url]");
		expect(sanitizeReplayRequestName("https://api.example.com/endpoint?token=secret")).toBe(
			"https://api.example.com/endpoint",
		);
	});

	it("hashes project ids and drops everything else on CTA outcomes", async () => {
		const outcomes = [
			"ao.tasks.created",
			"ao.tasks.create_failed",
			"ao.sessions.killed",
			"ao.sessions.kill_failed",
			"ao.settings.saved",
			"ao.renderer.settings_save_failed",
		];
		for (const event of outcomes) {
			const props = await sanitizeRendererProperties(event, {
				project_id: "demo-project",
				title: "raw user text",
				error: "raw error with /Users/alice/path",
			});
			expect(Object.keys(props)).toEqual(["project_id_hash"]);
		}
		expect(await sanitizeRendererProperties("ao.tasks.create_failed", { scope: "standalone", title: "raw" })).toEqual({
			scope: "standalone",
		});
	});

	it("keeps only the scope, error code and status on artifact session starts", async () => {
		expect(await sanitizeRendererProperties("ao.artifacts.session_started", { scope: "project", project_id: "demo-project", name: "plan.md" })).toEqual({ scope: "project" });
		expect(await sanitizeRendererProperties("ao.artifacts.session_started", { scope: "cloud" })).toEqual({ scope: "cloud" });
		expect(await sanitizeRendererProperties("ao.artifacts.session_started", { scope: "/Users/alice/secret" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.session_start_failed", {
			scope: "standalone", error_code: "AGENT_NOT_READY", http_status: 409, message: "Agent is not ready",
		})).toEqual({ scope: "standalone", error_code: "AGENT_NOT_READY", http_status: 409 });
		// The control plane's codes are lower case.
		expect(await sanitizeRendererProperties("ao.artifacts.session_start_failed", {
			scope: "cloud", error_code: "validation_error", http_status: 422,
		})).toEqual({ scope: "cloud", error_code: "validation_error", http_status: 422 });
		expect(await sanitizeRendererProperties("ao.artifacts.session_start_failed", {
			scope: "standalone", error_code: "agent not ready at /Users/alice", http_status: 200,
		})).toEqual({ scope: "standalone" });
	});

	it("keeps only enums and booleans on the artifact publish funnel", async () => {
		const leaks = { path: "/Users/alice/report.html", name: "report.html", url: "https://share.example/abc", title: "Q3 plan", session: "alice-session", emails: ["bob@example.com"] };
		expect(await sanitizeRendererProperties("ao.artifacts.publish_clicked", { ...leaks, already_published: false, signed_in: true }))
			.toEqual({ already_published: false, signed_in: true });
		expect(await sanitizeRendererProperties("ao.artifacts.sign_in_prompt_shown", { ...leaks, reason: "session_expired" })).toEqual({ reason: "session_expired" });
		expect(await sanitizeRendererProperties("ao.artifacts.sign_in_clicked", leaks)).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.published", { ...leaks, is_republish: true, video_size: "500mb_1gb" })).toEqual({ is_republish: true, video_size: "500mb_1gb" });
		expect(await sanitizeRendererProperties("ao.artifacts.published", { video_size: "524288001" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.publish_failed", { ...leaks, is_republish: false, reason: "too_large" }))
			.toEqual({ is_republish: false, reason: "too_large" });
		expect(await sanitizeRendererProperties("ao.artifacts.publish_cancelled", { ...leaks, is_republish: true })).toEqual({ is_republish: true });
		expect(await sanitizeRendererProperties("ao.artifacts.publish_blocked", { ...leaks, reason: "unsupported", is_republish: false }))
			.toEqual({ reason: "unsupported", is_republish: false });
		expect(await sanitizeRendererProperties("ao.artifacts.link_copied", { ...leaks, surface: "menu" })).toEqual({ surface: "menu" });
		expect(await sanitizeRendererProperties("ao.artifacts.unpublished", leaks)).toEqual({});
	});

	it("keeps only enums, a flag and a count on Recently opened", async () => {
		const leaks = { link_id: "roadmap", name: "roadmap.md", url: "https://orchestrator.inc/artifact/roadmap", content_url: "https://x.test/?vt=token", title: "Q3 plan" };
		expect(await sanitizeRendererProperties("ao.artifacts.recent_recorded", { ...leaks, source: "link", access: "restricted", evicted: true }))
			.toEqual({ source: "link", access: "restricted", evicted: true });
		expect(await sanitizeRendererProperties("ao.artifacts.recent_recorded", { source: "browser", access: "public", evicted: "yes" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.recent_opened", { ...leaks, owner: "shared" })).toEqual({ owner: "shared" });
		expect(await sanitizeRendererProperties("ao.artifacts.recent_opened", { owner: "alice" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.recent_open_failed", { ...leaks, reason: "not_found", message: "gone" })).toEqual({ reason: "not_found" });
		expect(await sanitizeRendererProperties("ao.artifacts.recent_removed", { ...leaks, action: "clear", count: 7 })).toEqual({ action: "clear", count: 7 });
		expect(await sanitizeRendererProperties("ao.artifacts.recent_removed", { action: "delete", count: 1.5 })).toEqual({});
	});

	it("drops artifact funnel values outside their vocabulary, and properties on events they do not belong to", async () => {
		expect(await sanitizeRendererProperties("ao.artifacts.publish_clicked", { already_published: "yes", signed_in: 1 })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.sign_in_prompt_shown", { reason: "Token expired for bob@example.com" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.publish_failed", { reason: "limit" })).toEqual({});
		// Cancelling is its own event, not a failure reason.
		expect(await sanitizeRendererProperties("ao.artifacts.publish_failed", { reason: "cancelled" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.publish_blocked", { reason: "refused" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.publish_cancelled", { reason: "other" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.link_copied", { surface: "email" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.published", { reason: "refused", scope: "project" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.artifacts.unpublished", { is_republish: true, surface: "panel" })).toEqual({});
	});

	it("silences the renamed artifact session events by their old names", () => {
		expect(isDeniedEvent("ao.artifacts.session_started", ["ao.renderer.artifact_create_succeeded"])).toBe(true);
		expect(isDeniedEvent("ao.artifacts.session_start_failed", ["ao.renderer.artifact_create_*"])).toBe(true);
		expect(isDeniedEvent("ao.artifacts.published", ["ao.renderer.artifact_create_*"])).toBe(false);
	});

	it("keeps bounded spawn source and typed failure fields", async () => {
		const props = await sanitizeRendererProperties("ao.orchestrators.spawned", {
			project_id: "demo-project",
			source: "board",
			provider_kind: "local",
			spawn_reason: "board",
		});
		expect(Object.keys(props).sort()).toEqual(["project_id_hash", "source"]);
		expect(props.source).toBe("board");

		const badSource = await sanitizeRendererProperties("ao.orchestrators.spawn_failed", {
			project_id: "demo-project",
			source: "/Users/alice/private",
		});
		expect(badSource).not.toHaveProperty("source");
		const failure = await sanitizeRendererProperties("ao.orchestrators.spawn_failed", {
			source: "settings", provider_kind: "remote", error_code: "PROJECT_NOT_FOUND", http_status: 404,
			request_id: "private", message: "private", project_id: "demo-project",
		});
		expect(failure).toMatchObject({ source: "settings", error_code: "PROJECT_NOT_FOUND", http_status: 404 });
		expect(failure).not.toHaveProperty("provider_kind");
		expect(failure).not.toHaveProperty("spawn_reason");
		expect(failure).not.toHaveProperty("request_id");
		expect(failure).not.toHaveProperty("message");
		const cloud = await sanitizeRendererProperties("ao.renderer.cloud_orchestrator_spawn_succeeded", {
			project_id: "cloud-project", provider_kind: "cloud", spawn_reason: "sidebar", sandbox_id: "private",
		});
		expect(cloud).toHaveProperty("project_id_hash");
		expect(cloud).not.toHaveProperty("provider_kind");
		expect(cloud).not.toHaveProperty("spawn_reason");
		expect(cloud).not.toHaveProperty("sandbox_id");
	});

	it("keeps every whitelisted spawn source (the shared ORCHESTRATOR_SPAWN_SOURCES list)", async () => {
		for (const source of ORCHESTRATOR_SPAWN_SOURCES) {
			const props = await sanitizeRendererProperties("ao.orchestrators.spawned", {
				project_id: "demo-project",
				source,
			});
			expect(Object.keys(props).sort()).toEqual(["project_id_hash", "source"]);
			expect(props.source).toBe(source);
		}
	});

	it("hashes the notification ID on sent and opened, matching the daemon's hash", async () => {
		// sha256("ntf_1"), the value the daemon's notifytelemetry test pins.
		const hash = "70a8ef0b19bf42bbf38c366410f5effd688c1b7af484a54ea55e1d5bbf2aefad";
		expect(await sanitizeRendererProperties("ao.notifications.opened", {
			target: "session", type: "needs_input", channel: "desktop_os", notification_id: "ntf_1", ms_since_sent: 1234.4, title: "secret",
		})).toEqual({ target: "session", type: "needs_input", channel: "desktop_os", notification_id_hash: hash, ms_since_sent: 1234 });
		expect(await sanitizeRendererProperties("ao.notifications.sent", {
			type: "pr_merged", channel: "desktop_os", notification_id: "ntf_1", held_out: false, body: "secret",
		})).toEqual({ type: "pr_merged", channel: "desktop_os", notification_id_hash: hash, held_out: false });
		// The daemon owns in_app and mobile_push; unknown types are dropped.
		expect(await sanitizeRendererProperties("ao.notifications.sent", { type: "bogus", channel: "in_app" })).toEqual({});
	});

	it("keeps only live-session counts on the desktop heartbeat", async () => {
		expect(await sanitizeRendererProperties("ao.app.active", {
			channel: "renderer", sessions_needs_input: 2, workers_live: 3, oldest_needs_input_age_ms: 90_000, sessions_terminated: 4, repo: "x",
		})).toEqual({ channel: "renderer", sessions_needs_input: 2, workers_live: 3, oldest_needs_input_age_ms: 90_000 });
	});

	it("keeps only enum values on notification events", async () => {
		expect(await sanitizeRendererProperties("ao.notifications.opened", { target: "pr" })).toEqual({
			target: "pr",
		});
		expect(await sanitizeRendererProperties("ao.notifications.opened", { target: "http://x" })).toEqual({});
		expect(await sanitizeRendererProperties("ao.notifications.read", { scope: "all" })).toEqual({
			scope: "all",
		});
		expect(await sanitizeRendererProperties("ao.renderer.notification_mark_read_failed", { scope: "all" })).toEqual({
			scope: "all",
		});
		expect(
			await sanitizeRendererProperties("ao.notifications.read", { scope: "everything" }),
		).toEqual({});
	});

	it("keeps only known action and view values on topbar clicks", async () => {
		expect(
			await sanitizeRendererProperties("ao.renderer.topbar_action_clicked", { action: "open_orchestrator", view: "worker" }),
		).toEqual({ action: "open_orchestrator", view: "worker" });
		expect(
			await sanitizeRendererProperties("ao.renderer.topbar_action_clicked", { action: "/Users/me/repo", view: "settings", extra: 1 }),
		).toEqual({});
	});

	it("keeps a hashed project id, shared editor id, and target kind on open_in_editor_succeeded", async () => {
		const props = await sanitizeRendererProperties("ao.editor.opened", {
			project_id: "demo-project",
			editor_id: "vscode",
			target_kind: "editor",
		});
		expect(Object.keys(props).sort()).toEqual(["editor_id", "project_id_hash", "target_kind"]);
		expect(props.editor_id).toBe("vscode");
		expect(props.target_kind).toBe("editor");

		const bogus = await sanitizeRendererProperties("ao.editor.opened", {
			project_id: "demo-project",
			// Not a real editor id — must not be forwarded as-is.
			editor_id: "/Users/alice/bin/notepad",
			target_kind: "everything",
		});
		expect(bogus).not.toHaveProperty("editor_id");
		expect(bogus).not.toHaveProperty("target_kind");
	});

	it("keeps the editor id and target kind on open_in_editor_succeeded", async () => {
		const props = await sanitizeRendererProperties("ao.editor.opened", {
			project_id: "demo-project",
			editor_id: "cursor",
			target_kind: "editor",
		});
		expect(Object.keys(props).sort()).toEqual(["editor_id", "project_id_hash", "target_kind"]);
		expect(props.editor_id).toBe("cursor");
		expect(props.target_kind).toBe("editor");
	});

	it("reports open_in_editor_failed with only the hashed project id", async () => {
		const props = await sanitizeRendererProperties("ao.renderer.open_in_editor_failed", {
			project_id: "demo-project",
			// Never part of the contract; must not leak through.
			error: "EDITOR_LAUNCH_FAILED: Could not launch VS Code",
		});
		expect(Object.keys(props)).toEqual(["project_id_hash"]);
	});

	it("allowlists ao.setup.checked to booleans, bounded counts and registry ids", async () => {
		expect(await sanitizeRendererProperties("ao.setup.checked", {
			git: true, gh: true, gh_signed_in: false, agents_installed: 2, agents_signed_in: 1,
			agents_installed_ids: "claude-code,codex", agents_signed_in_ids: "claude-code",
			detail: "/Users/someone/bin/git", github_login: "someone",
		})).toEqual({
			git: true, gh: true, gh_signed_in: false, agents_installed: 2, agents_signed_in: 1,
			agents_installed_ids: "claude-code,codex", agents_signed_in_ids: "claude-code",
		});
		expect(await sanitizeRendererProperties("ao.setup.checked", { git: "yes", agents_installed: -1, agents_installed_ids: "../../etc,Claude Code" })).toEqual({});
	});

	it("keeps only a stable error code on request failures", async () => {
		expect(await sanitizeRendererProperties("ao.requests.failed", { operation: "GET /api/v1/sessions/:id/workspace/files", status: 404, error_category: "http_4xx", error_code: "SESSION_WORKSPACE_NOT_FOUND", message: "Session workspace not found" })).toEqual({
			operation: "GET /api/v1/sessions/:id/workspace/files", status: 404, error_category: "http_4xx", error_code: "SESSION_WORKSPACE_NOT_FOUND",
		});
		expect(await sanitizeRendererProperties("ao.requests.failed", { error_code: "/Users/someone/repo" })).toEqual({});
	});

	it("whitelists coarse daemon failure fields and drops messages", async () => {
		const props = await sanitizeRendererProperties("ao.daemon.failed", {
			daemon_state: "error",
			code: "spawn_failed",
			exit_code: 1,
			signal: "SIGKILL",
			message: "spawn /Users/alice/ao failed",
		});
		expect(props).toEqual({ daemon_state: "error", code: "spawn_failed", exit_code: 1, signal: "SIGKILL" });
		expect(await sanitizeRendererProperties("ao.daemon.failed", { code: "exited", exit_reason: "store_open_failed" })).toEqual({ code: "exited", exit_reason: "store_open_failed" });
		expect(await sanitizeRendererProperties("ao.daemon.failed", { code: "exited", exit_code: 3221225477, exit_reason: "crashed" })).toEqual({ code: "exited", exit_code: 3221225477, exit_reason: "crashed" });
		expect(await sanitizeRendererProperties("ao.daemon.failed", { code: "exited", exit_reason: "open store: /Users/alice/.ao/ao.db" })).toEqual({ code: "exited" });
	});

	it("whitelists normalized api_error fields", async () => {
		const props = await sanitizeRendererProperties("ao.requests.failed", {
			operation: "GET /api/v1/projects/:id",
			error_category: "http_5xx",
			status: 500,
			body: "raw response body",
		});
		expect(props).toEqual({ operation: "GET /api/v1/projects/:id", error_category: "http_5xx", status: 500 });
	});

	it("keeps only the reason enum on terminal_attach_failed", async () => {
		expect(await sanitizeRendererProperties("ao.terminals.attach_failed", { reason: "open_timeout" })).toEqual({
			reason: "open_timeout",
		});
		expect(
			await sanitizeRendererProperties("ao.terminals.attach_failed", { reason: "something else" }),
		).toEqual({});
	});
});

describe("reserveCapture", () => {
	it("allows up to 5 captures of a name within a minute", () => {
		const start = 1_000_000;
		for (let i = 0; i < 5; i += 1) {
			expect(reserveCapture("ao.routes.viewed", start + i)).toBe(true);
		}
		expect(reserveCapture("ao.routes.viewed", start + 5)).toBe(false);
	});

	it("tracks each name in its own window", () => {
		const start = 2_000_000;
		for (let i = 0; i < 5; i += 1) {
			reserveCapture("ao.routes.viewed", start + i);
		}
		expect(reserveCapture("exception:TypeError", start)).toBe(true);
	});

	it("resets the burst window once a minute elapses", () => {
		const start = 3_000_000;
		for (let i = 0; i < 5; i += 1) {
			reserveCapture("ao.app.loaded", start + i);
		}
		expect(reserveCapture("ao.app.loaded", start + 60_001)).toBe(true);
	});

	it("caps the daily total even when calls are paced under the burst limit", () => {
		const name = "ao.renderer.paced_loop";
		let start = 10_000_000;
		let allowed = 0;
		for (let i = 0; i < 210; i += 1) {
			if (reserveCapture(name, start)) allowed += 1;
			start += 60_000; // one call per simulated minute: never trips the burst cap
		}
		expect(allowed).toBe(200);
	});

	it("resets the daily ceiling after 24 hours", () => {
		const name = "ao.renderer.daily_reset";
		let start = 20_000_000;
		for (let i = 0; i < 200; i += 1) {
			expect(reserveCapture(name, start)).toBe(true);
			start += 60_000;
		}
		expect(reserveCapture(name, start)).toBe(false);
		expect(reserveCapture(name, start + 24 * 60 * 60_000)).toBe(true);
	});
});

describe("daily active heartbeat", () => {
	it("derives the running channel from the version string", () => {
		expect(versionChannelFrom("0.11.3")).toBe("stable");
		expect(versionChannelFrom("0.11.3-nightly.5")).toBe("nightly");
		expect(versionChannelFrom("0.12.0-NIGHTLY.1")).toBe("nightly");
		// A pinned feature build is not nightly, and an absent version is unknown.
		expect(versionChannelFrom("0.11.3-feature.42")).toBe("stable");
		// Release candidates have their own PostHog channel.
		expect(versionChannelFrom("0.15.8-rc.1")).toBe("rc");
		expect(versionChannelFrom("0.15.8-rc.12")).toBe("rc");
		expect(versionChannelFrom("")).toBe("unknown");
		expect(versionChannelFrom("unknown")).toBe("unknown");
	});

	it("classifies the desktop app with client=desktop on every event", () => {
		const ctx = buildTelemetryContext("0.11.3", "darwin", "stable");
		expect(ctx.client).toBe("desktop");
	});

	it("carries intent and reality as separate context properties", () => {
		const ctx = buildTelemetryContext("0.11.3", "darwin", "nightly");
		// opted into nightly, still running a stable binary: the gap is the signal.
		expect(ctx.release_channel).toBe("nightly");
		expect(ctx.version_channel).toBe("stable");
	});

	it("maps the Updates setting to a release channel, not the version string", () => {
		expect(releaseChannelFrom({ channel: "latest", feature: null })).toBe("stable");
		expect(releaseChannelFrom({ channel: "nightly", feature: null })).toBe("nightly");
		// A pinned feature build wins regardless of the underlying channel, which
		// is what version-string parsing got wrong.
		expect(releaseChannelFrom({ channel: "latest", feature: 1234 })).toBe("feature");
		expect(releaseChannelFrom({ channel: "nightly", feature: 1234 })).toBe("feature");
		expect(releaseChannelFrom(null)).toBe("unknown");
		expect(releaseChannelFrom({})).toBe("unknown");
	});

	it("reports only the two channel names on a switch", async () => {
		const safe = await sanitizeRendererProperties("ao.renderer.update_channel_changed", {
			from_channel: "stable",
			to_channel: "nightly",
			feature: 1234,
			branch: "feat/secret-thing",
		});
		expect(safe).toEqual({ from_channel: "stable", to_channel: "nightly" });
	});

	it("drops an unrecognised channel value", async () => {
		const safe = await sanitizeRendererProperties("ao.renderer.update_channel_changed", {
			from_channel: "canary",
			to_channel: "nightly",
		});
		expect(safe).toEqual({ to_channel: "nightly" });
	});

	it("reserves one active capture per UTC day, not per six-hour slot", () => {
		const storage = memoryStorage();
		expect(reserveDailyActiveCapture(storage, new Date("2026-07-12T00:05:00.000Z"))).toBe(true);
		// Every later hour of the same UTC day is refused. Under the old
		// six-hour slotting, 06:00, 12:00 and 18:00 each reserved again, so one
		// install could report four times a day.
		expect(reserveDailyActiveCapture(storage, new Date("2026-07-12T05:59:59.000Z"))).toBe(false);
		expect(reserveDailyActiveCapture(storage, new Date("2026-07-12T06:00:00.000Z"))).toBe(false);
		expect(reserveDailyActiveCapture(storage, new Date("2026-07-12T12:00:00.000Z"))).toBe(false);
		expect(reserveDailyActiveCapture(storage, new Date("2026-07-12T18:00:00.000Z"))).toBe(false);
		expect(reserveDailyActiveCapture(storage, new Date("2026-07-12T23:59:59.000Z"))).toBe(false);
		expect(reserveDailyActiveCapture(storage, new Date("2026-07-13T00:00:00.000Z"))).toBe(true);
	});

	it("treats a slot record left by an older build as today already reported", () => {
		// The upgrade path: a build that emitted per slot wrote { date, slots }.
		// Reading it must not hand out a fresh reservation for the same day.
		const storage = memoryStorage();
		storage.setItem("ao.telemetry.activeSlotsByDate", JSON.stringify({ date: "2026-07-12", slots: [0] }));
		expect(reserveDailyActiveCapture(storage, new Date("2026-07-12T14:00:00.000Z"))).toBe(false);
		expect(reserveDailyActiveCapture(storage, new Date("2026-07-13T00:00:00.000Z"))).toBe(true);
	});

	it("reserves once per day without storage, so a private-mode window still reports once", () => {
		expect(reserveDailyActiveCapture(undefined, new Date("2026-07-12T01:00:00.000Z"))).toBe(true);
		expect(reserveDailyActiveCapture(undefined, new Date("2026-07-12T19:00:00.000Z"))).toBe(false);
		expect(reserveDailyActiveCapture(undefined, new Date("2026-07-13T01:00:00.000Z"))).toBe(true);
	});


	it("emits once at startup and stays silent for the rest of the UTC day", () => {
		const storage = memoryStorage();
		const captured: string[] = [];
		let now = new Date("2026-07-12T08:00:00.000Z");

		const stop = startDailyActiveHeartbeat({
			storage,
			now: () => now,
			capture: () => {
				captured.push(now.toISOString());
			},
			window,
			document,
		});
		try {
			expect(captured).toEqual(["2026-07-12T08:00:00.000Z"]);

			window.dispatchEvent(new Event("focus"));
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
			expect(captured).toHaveLength(1);

			// Later the same day, focus no longer produces a second event. This is
			// the four-per-day reduction, and it is the whole point of the change.
			now = new Date("2026-07-12T12:00:00.000Z");
			window.dispatchEvent(new Event("focus"));
			now = new Date("2026-07-12T20:00:00.000Z");
			window.dispatchEvent(new Event("focus"));
			expect(captured).toEqual(["2026-07-12T08:00:00.000Z"]);

			// The next UTC day reports again.
			now = new Date("2026-07-13T09:00:00.000Z");
			window.dispatchEvent(new Event("focus"));
			expect(captured).toEqual(["2026-07-12T08:00:00.000Z", "2026-07-13T09:00:00.000Z"]);
		} finally {
			stop();
		}
	});

	it("releases a pending heartbeat on pagehide without clearing the next window's reservation", async () => {
		const storage = memoryStorage();
		const day = new Date("2026-07-23T08:00:00.000Z");
		const events = new EventTarget();
		let complete!: (value: boolean) => void;
		const pending = new Promise<boolean>((resolve) => { complete = resolve; });
		const capture = vi.fn((_signal: AbortSignal) => pending);
		const stop = startDailyActiveHeartbeat({ storage, now: () => day, capture, window: events, document });
		try {
			events.dispatchEvent(new Event("pagehide"));
			expect(capture.mock.calls[0]?.[0].aborted).toBe(true);
			expect(reserveDailyActiveCapture(storage, day)).toBe(true);
			complete(false);
			await pending;
			expect(reserveDailyActiveCapture(storage, day)).toBe(false);
		} finally {
			stop();
		}
	});

	it("retries the same UTC day when PostHog rejects the first capture", async () => {
		const storage = memoryStorage();
		let attempts = 0;
		const dayTime = new Date("2026-07-23T08:00:00.000Z");
		const stop = startDailyActiveHeartbeat({
			storage,
			now: () => dayTime,
			capture: () => {
				attempts += 1;
				return attempts > 1;
			},
			window,
			document,
		});
		try {
			await Promise.resolve();
			window.dispatchEvent(new Event("focus"));
			await Promise.resolve();

			expect(attempts).toBe(2);
			expect(reserveDailyActiveCapture(storage, new Date("2026-07-23T09:00:00.000Z"))).toBe(false);
		} finally {
			stop();
		}
	});
});

describe("route view reservation", () => {
	it("reserves one capture per surface per UTC date", () => {
		const storage = memoryStorage();

		expect(reserveRouteViewCapture(storage, "session_detail", new Date("2026-07-12T08:00:00.000Z"))).toBe(true);
		expect(reserveRouteViewCapture(storage, "session_detail", new Date("2026-07-12T09:00:00.000Z"))).toBe(false);
		expect(reserveRouteViewCapture(storage, "project_board", new Date("2026-07-12T09:00:00.000Z"))).toBe(true);
		expect(reserveRouteViewCapture(storage, "session_detail", new Date("2026-07-13T00:00:00.000Z"))).toBe(true);
	});
});

// Uses the real SDK: reset() reloads feature flags, and opt_out_capturing does
// not stop /flags, so an opt-out has to disable flags through configuration.
describe("feature flags across an in-session analytics opt-out", () => {
	it("sends no /flags request after opting out and loads flags again on opt-in", async () => {
		vi.useFakeTimers();
		const client = new PostHog();
		const urls: string[] = [];
		try {
			client.init("phc_test", buildPostHogConfig("ins_flags-test"));
			(client as unknown as { _send_request: (options: { url: string }) => void })._send_request = (options) => {
				urls.push(options.url);
			};
			await vi.advanceTimersByTimeAsync(2_000);
			urls.length = 0;

			stopPostHogForOptOut(client);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(urls.filter((url) => url.includes("/flags"))).toEqual([]);

			resumePostHogAfterOptIn(client);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(urls.some((url) => url.includes("/flags"))).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});

// /flags requests bypass before_send, so nothing the SDK stores from the page
// may ride along: the raw route names projects and sessions.
describe("feature flag requests carry no page route", () => {
	it("sends no initial URL or referrer in /flags after a capture and identify", async () => {
		vi.useFakeTimers();
		const original = window.location.href;
		window.history.replaceState(null, "", "/#/projects/private-project/sessions/secret-session?ref=private");
		const client = new PostHog();
		const bodies: string[] = [];
		try {
			client.init("phc_test", buildPostHogConfig("ins_route-test"));
			(client as unknown as { _send_request: (options: { url: string; data?: unknown }) => void })._send_request = (options) => {
				if (options.url.includes("/flags")) bodies.push(JSON.stringify(options.data ?? {}));
			};
			client.capture("ao.app.loaded", withTelemetryContext({}));
			client.identify("user_A", { ao_cloud_user_id: "user_A" });
			await vi.advanceTimersByTimeAsync(2_000);
			expect(bodies.length).toBeGreaterThan(0);
			for (const body of bodies) {
				expect(body).not.toMatch(/private-project|secret-session|\$initial_current_url|\$initial_referrer/);
			}
		} finally {
			window.history.replaceState(null, "", original);
			vi.useRealTimers();
		}
	});
});

it("stamps renderer context only for an official build", () => {
	vi.stubEnv("VITE_AO_OFFICIAL_BUILD", "");
	expect(buildTelemetryContext("1.2.3", "darwin")).not.toHaveProperty("official_build");
	vi.stubEnv("VITE_AO_OFFICIAL_BUILD", "true");
	expect(buildTelemetryContext("1.2.3", "darwin")).toHaveProperty("official_build", true);
	vi.unstubAllEnvs();
});
