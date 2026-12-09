import type { TelemetryBootstrap } from "../shared/telemetry";

// ao.app.quit_requested: one event per quit attempt, built and posted by main
// (the window may already be gone: a tray quit, an OS shutdown). Main holds a
// user quit until the event is delivered or QUIT_EVENT_HOLD_MS pass; an update
// restart and an OS shutdown are never held. A quit, and a close to the menu
// bar, also ask the daemon to send ao.sessions.state_snapshot and
// ao.sessions.state_rollup (with triggers that tell the two apart), waiting at
// most DAEMON_FLUSH_WAIT_MS; a cancelled attempt does not, since the app was
// never left. See docs/telemetry.md.

export const QUIT_EVENT = "ao.app.quit_requested";
export const QUIT_EVENT_HOLD_MS = 2_000;
export const DAEMON_FLUSH_WAIT_MS = 1_000;

export const QUIT_METHODS = ["window_close", "cmd_q", "app_menu_quit", "tray_quit", "tray_quit_completely", "update_restart", "os_shutdown", "other"] as const;
export type QuitMethod = (typeof QUIT_METHODS)[number];
export type QuitResult = "quit" | "hidden_to_tray" | "cancelled";
export type ConfirmAnswer = "quit" | "cancel" | "second_cmd_q";

export type QuitProperties = {
	method: QuitMethod;
	result: QuitResult;
	confirm_shown: boolean;
	confirm_answer?: ConfirmAnswer;
	open_ms: number;
};

/** Same matching as the renderer's isDeniedEvent: exact names and `prefix*`. */
export function quitEventDenied(disabled: readonly string[]): boolean {
	const name = QUIT_EVENT.toLowerCase();
	return disabled.some((raw) => {
		const rule = raw.trim().toLowerCase();
		if (rule === "" || rule === "*") return false;
		return rule.endsWith("*") ? rule.length > 1 && name.startsWith(rule.slice(0, -1)) : rule === name;
	});
}

/**
 * The PostHog capture body, with the context keys every desktop event carries
 * (buildTelemetryContext in the renderer). Null when the kill switch silences
 * the event.
 */
export function buildQuitEvent(
	bootstrap: TelemetryBootstrap,
	projectKey: string,
	properties: QuitProperties,
	nowMs: number,
	daemonVersion?: string | null,
): Record<string, unknown> | null {
	if (!projectKey || quitEventDenied(bootstrap.disabledEvents)) return null;
	const version = bootstrap.appVersion.trim() || "unknown";
	const install = bootstrap.install;
	const context: Record<string, unknown> = {
		token: projectKey,
		distinct_id: bootstrap.cloudUserId ?? bootstrap.distinctId,
		install_id: bootstrap.installId,
		client: "desktop",
		app_version: version,
		ao_version: version,
		platform: bootstrap.platform,
		...(import.meta.env.VITE_AO_OFFICIAL_BUILD === "true" ? { official_build: true } : {}),
		version_channel: /-rc\./i.test(version) ? "rc" : version === "unknown" ? "unknown" : /-nightly\./i.test(version) ? "nightly" : "stable",
		telemetry_schema_version: 3,
		is_signed_in: bootstrap.cloudUserId !== undefined,
		...(bootstrap.cloudUserId ? {} : { $process_person_profile: false }),
		...(bootstrap.experimentCohort === undefined ? {} : { experiment_cohort: bootstrap.experimentCohort }),
		...(bootstrap.firstAppVersion ? { first_app_version: bootstrap.firstAppVersion } : {}),
		...(daemonVersion && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(daemonVersion) ? { daemon_version: daemonVersion } : {}),
		...(bootstrap.installTimestampMs === undefined ? {} : { days_since_install: Math.max(0, Math.floor((nowMs - bootstrap.installTimestampMs) / 86_400_000)) }),
		...(install
			? {
					arch: install.arch,
					install_source: install.installSource,
					...(install.installedAt ? { installed_at: install.installedAt } : {}),
					is_ci: install.isCi,
					is_container: install.isContainer,
					...(install.machineIdHash ? { machine_id_hash: install.machineIdHash } : {}),
				}
			: {}),
	};
	return { event: QUIT_EVENT, properties: { ...context, ...properties }, timestamp: new Date(nowMs).toISOString() };
}

/** Resolves when work settles or capMs pass, whichever is first. Never rejects. */
export function capped(work: Promise<unknown>, capMs: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		work.then(() => undefined, () => undefined),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, capMs);
		}),
	]).finally(() => clearTimeout(timer));
}

/**
 * Tracks one quit attempt from its trigger (begin) to its outcome (finish).
 * The first trigger names the method; a confirm dialog adds its answer.
 */
export function createQuitTelemetry(deps: {
	launchedAtMs: number;
	now(): number;
	/** Posts the event; resolves when delivered or failed. */
	send(properties: QuitProperties): Promise<void>;
	/** Asks the daemon for its quit (or hide) snapshot and rollup. */
	flushDaemon(method: QuitMethod, result: Exclude<QuitResult, "cancelled">): Promise<void>;
}) {
	let attempt: { method: QuitMethod; confirmShown: boolean; confirmAnswer?: ConfirmAnswer } | null = null;
	return {
		begin(method: QuitMethod): void {
			attempt ??= { method, confirmShown: false };
		},
		/** The method of the attempt in progress, if any. */
		method(): QuitMethod | null {
			return attempt?.method ?? null;
		},
		confirmShown(): void {
			if (attempt) attempt.confirmShown = true;
		},
		confirmAnswer(answer: ConfirmAnswer): void {
			if (attempt?.confirmShown) attempt.confirmAnswer = answer;
		},
		/**
		 * Ends the attempt and sends its event. The returned promise is how long
		 * a caller may hold the quit: at most QUIT_EVENT_HOLD_MS.
		 */
		finish(result: QuitResult): Promise<void> {
			const done = attempt;
			attempt = null;
			if (!done) return Promise.resolve();
			const properties: QuitProperties = {
				method: done.method,
				result,
				confirm_shown: done.confirmShown,
				...(done.confirmAnswer ? { confirm_answer: done.confirmAnswer } : {}),
				open_ms: Math.max(0, Math.round(deps.now() - deps.launchedAtMs)),
			};
			const flushed = result === "cancelled" ? Promise.resolve() : capped(deps.flushDaemon(done.method, result), DAEMON_FLUSH_WAIT_MS);
			return capped(Promise.allSettled([deps.send(properties), flushed]), QUIT_EVENT_HOLD_MS);
		},
	};
}
