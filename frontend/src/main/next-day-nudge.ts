/**
 * Next-day nudge: one notification, the day after someone's first day with AO,
 * that reaches them only if they have not opened AO again.
 *
 * On a first-day quit, main asks the OS (or, on macOS, our sender) to show it
 * about 20 hours later; every launch cancels whatever is still pending, so
 * someone who comes back never sees it.
 *  - Windows: a ScheduledToastNotification under the app's AppUserModelID. The
 *    OS holds it, so neither the app nor the daemon needs to run.
 *  - Linux: a transient systemd user timer that runs notify-send.
 *  - macOS: an APNs push. The app hands its device token and the rendered
 *    text to the nudge sender, which pushes at the due time.
 * A fixed share of installs (the holdout) is never nudged, so the lift on
 * day-2 return can be measured. Both arms report the same events.
 */
import { createHash } from "node:crypto";
import {
	NEXT_DAY_NUDGE_COPY,
	NUDGE_BODY_MAX,
	NUDGE_TITLE_MAX,
	type NudgeCopy,
	type NudgeTemplateId,
} from "../shared/next-day-nudge-copy";

export const NUDGE_HOLDOUT_PERCENT = 20;
/** Only installs younger than this are nudged: the nudge is about day two. */
export const NUDGE_FIRST_DAY_MS = 24 * 60 * 60 * 1000;
/** How long after the quit the nudge is due, before the daytime clamp. */
export const NUDGE_DELAY_MS = 20 * 60 * 60 * 1000;
/** Local hours a nudge may arrive in: [start, end). */
export const NUDGE_DAY_START_HOUR = 9;
export const NUDGE_DAY_END_HOUR = 20;
/** Where a too-early or too-late nudge is moved to. */
export const NUDGE_FALLBACK_HOUR = 10;
export const NUDGE_TAG = "ao-next-day";
export const NUDGE_LINUX_UNIT = "ao-next-day-nudge";

export const NUDGE_SCHEDULED_EVENT = "ao.app.next_day_nudge_scheduled";
export const NUDGE_RETURNED_EVENT = "ao.app.next_day_nudge_returned";

export type NudgeArm = "treatment" | "holdout";

/** Stable per install: the same install always lands in the same arm. */
export function nudgeArm(installId: string, holdoutPercent = NUDGE_HOLDOUT_PERCENT): NudgeArm {
	const bucket = createHash("sha256").update(`next-day-nudge:${installId}`).digest().readUInt32BE(0) % 100;
	return bucket < holdoutPercent ? "holdout" : "treatment";
}

export function nudgeEligible(installCreatedMs: number | undefined, nowMs: number): boolean {
	if (installCreatedMs === undefined || !Number.isFinite(installCreatedMs) || installCreatedMs > nowMs) return false;
	return nowMs - installCreatedMs < NUDGE_FIRST_DAY_MS;
}

/** quit + 20 h, moved into local daytime (09:00-20:00). Uses the machine's local time zone. */
export function nudgeSendAt(quitMs: number): number {
	const due = new Date(quitMs + NUDGE_DELAY_MS);
	const hour = due.getHours();
	if (hour >= NUDGE_DAY_START_HOUR && hour < NUDGE_DAY_END_HOUR) return due.getTime();
	const moved = new Date(due);
	if (hour >= NUDGE_DAY_END_HOUR) moved.setDate(moved.getDate() + 1);
	moved.setHours(NUDGE_FALLBACK_HOUR, 0, 0, 0);
	return moved.getTime();
}

/** What the person did on day one, read from the daemon at quit. */
export interface DayOneFacts {
	/** Durable count of work sessions this install ever started. */
	lifetimeWorkSessions?: number;
	latestWorker?: LatestWorker;
}

export interface LatestWorker {
	title: string;
	agent: string;
	minutes: number;
	finished: boolean;
	/** ao://sessions/{project}/{session}, when the session can be linked. */
	link?: string;
}

const AGENT_NAMES: Record<string, string> = {
	"claude-code": "Claude Code",
	codex: "Codex",
	cursor: "Cursor",
	opencode: "OpenCode",
	"opencode-v2": "OpenCode",
	copilot: "Copilot",
	kiro: "Kiro",
	amp: "Amp",
	aider: "Aider",
	gemini: "Gemini",
	droid: "Droid",
	devin: "Devin",
};

/** Statuses where the worker's work is done and waiting on the person; anything else (still working, failing CI, changes requested, no signal) is not "finished". */
const FINISHED = new Set(["idle", "exited", "pr_open", "draft", "review_pending", "approved", "mergeable", "merged", "commented"]);

/** The most recently active worker in the daemon's GET /api/v1/sessions list. */
export function latestWorkerFrom(sessions: unknown): LatestWorker | undefined {
	if (!Array.isArray(sessions)) return undefined;
	let best: { row: Record<string, unknown>; at: number } | undefined;
	for (const value of sessions) {
		if (!value || typeof value !== "object") continue;
		const row = value as Record<string, unknown>;
		if (row.kind !== "worker") continue;
		const at = Date.parse(String(row.lastEventAt ?? row.updatedAt ?? ""));
		if (!Number.isFinite(at)) continue;
		if (!best || at > best.at) best = { row, at };
	}
	if (!best) return undefined;
	const { row, at } = best;
	const created = Date.parse(String(row.createdAt ?? ""));
	const harness = typeof row.harness === "string" ? row.harness : "";
	const title = typeof row.displayName === "string" ? row.displayName.trim() : "";
	const project = typeof row.projectId === "string" ? row.projectId : "";
	const id = typeof row.id === "string" ? row.id : "";
	return {
		title,
		agent: AGENT_NAMES[harness] ?? (harness ? harness : "Your agent"),
		minutes: Number.isFinite(created) && at > created ? Math.max(1, Math.round((at - created) / 60_000)) : 0,
		finished: FINISHED.has(String(row.status ?? "")),
		...(project && id ? { link: `ao://sessions/${encodeURIComponent(project)}/${encodeURIComponent(id)}` } : {}),
	};
}

export interface RenderedNudge {
	template: NudgeTemplateId;
	/** Which wording of the template was used (NudgeCopy.id). */
	variant: string;
	title: string;
	body: string;
	link?: string;
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

function fill(template: string, slots: Record<string, string>): string | undefined {
	let missing = false;
	const out = template.replace(/\{(\w+)\}/g, (_match, key: string) => {
		const value = slots[key];
		if (!value) missing = true;
		return value ?? "";
	});
	return missing ? undefined : out;
}

/** Stands in for the worker's title when the text leaves the machine (macOS APNs): titles come from prompts, which AO does not send. */
export const PRIVATE_TASK_LABEL = "Your last task";

/** One of the template's variants, fixed per install. */
export function pickVariant(variants: readonly NudgeCopy[], installId: string): NudgeCopy {
	const index = createHash("sha256").update(`next-day-nudge-variant:${installId}`).digest().readUInt32BE(0) % variants.length;
	return variants[index];
}

export function renderNudge(
	facts: DayOneFacts,
	copy: Record<NudgeTemplateId, readonly NudgeCopy[]> = NEXT_DAY_NUDGE_COPY,
	options: { localOnly: boolean; installId?: string } = { localOnly: true },
): RenderedNudge {
	const worker = facts.latestWorker;
	let template: NudgeTemplateId = "generic";
	if (worker) template = worker.finished ? "worker_finished" : "worker_started";
	else if (facts.lifetimeWorkSessions === 0) template = "never_started";
	const slots: Record<string, string> = worker
		? { task: worker.title && !options.localOnly ? PRIVATE_TASK_LABEL : clip(worker.title, 40), agent: worker.agent, minutes: worker.minutes > 0 ? String(worker.minutes) : "" }
		: {};
	const installId = options.installId ?? "";
	const chosen = pickVariant(copy[template], installId);
	const title = fill(chosen.title, slots);
	const body = fill(chosen.body, slots);
	if (title === undefined || body === undefined) {
		const fallback = pickVariant(copy.generic, installId);
		return { template: "generic", variant: fallback.id, title: clip(fallback.title, NUDGE_TITLE_MAX), body: clip(fallback.body, NUDGE_BODY_MAX) };
	}
	return {
		template,
		variant: chosen.id,
		title: clip(title, NUDGE_TITLE_MAX),
		body: clip(body, NUDGE_BODY_MAX),
		...(worker?.link && options.localOnly ? { link: worker.link } : {}),
	};
}

export interface ScheduledNudge extends RenderedNudge {
	sendAtMs: number;
}

/** "scheduled", or why the OS was not handed the nudge. */
export type ScheduleOutcome = "scheduled" | "unsupported" | "failed";

export interface NudgeScheduler {
	schedule(nudge: ScheduledNudge): Promise<ScheduleOutcome>;
	/** Best effort; never throws. */
	cancel(): Promise<void>;
}

export type RunCommand = (
	command: string,
	args: string[],
	options?: { env?: Record<string, string>; timeoutMs?: number },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

// ---------------------------------------------------------------- Windows

function xmlEscape(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Toast XML. A session link opens through the app's registered ao:// protocol; without one, a click starts the app from its Start menu shortcut. */
export function windowsToastXml(nudge: RenderedNudge): string {
	const launch = nudge.link ? ` activationType="protocol" launch="${xmlEscape(nudge.link)}"` : "";
	return `<toast${launch}><visual><binding template="ToastGeneric"><text>${xmlEscape(nudge.title)}</text><text>${xmlEscape(nudge.body)}</text></binding></visual></toast>`;
}

/**
 * Windows PowerShell 5.1 (always present) loads the WinRT notification types.
 * Input arrives base64 JSON in AO_NUDGE, so nothing user-written is ever
 * spliced into the script.
 */
export const WINDOWS_NUDGE_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"$d = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AO_NUDGE)) | ConvertFrom-Json",
	"[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
	"[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
	"$n = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($d.aumid)",
	`foreach ($s in @($n.GetScheduledToastNotifications())) { if ($s.Tag -eq '${NUDGE_TAG}') { $n.RemoveFromSchedule($s) } }`,
	"if ($d.cancel) { exit 0 }",
	"$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
	"$x.LoadXml($d.xml)",
	"$t = New-Object Windows.UI.Notifications.ScheduledToastNotification($x, [DateTimeOffset]::FromUnixTimeMilliseconds([long]$d.sendAtMs))",
	`$t.Tag = '${NUDGE_TAG}'`,
	"$t.Group = 'ao-retention'",
	"$n.AddToSchedule($t)",
].join("\n");

export function createWindowsNudgeScheduler(deps: { run: RunCommand; aumid: string }): NudgeScheduler {
	const invoke = (payload: Record<string, unknown>) =>
		deps.run(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", WINDOWS_NUDGE_SCRIPT],
			{ env: { AO_NUDGE: Buffer.from(JSON.stringify({ aumid: deps.aumid, ...payload }), "utf8").toString("base64") }, timeoutMs: 15_000 },
		);
	return {
		async schedule(nudge) {
			try {
				const result = await invoke({ xml: windowsToastXml(nudge), sendAtMs: nudge.sendAtMs });
				return result.code === 0 ? "scheduled" : "failed";
			} catch {
				return "failed";
			}
		},
		async cancel() {
			try { await invoke({ cancel: true }); } catch { /* best effort */ }
		},
	};
}

// ---------------------------------------------------------------- Linux

/** systemd OnCalendar wants a calendar time, not an epoch: "YYYY-MM-DD HH:MM:SS UTC". */
export function systemdCalendar(ms: number): string {
	return `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/**
 * Runs under the user's systemd manager. notify-send --wait/--action needs
 * libnotify 0.7.9+; an older one shows a plain notification instead. A click
 * opens the app, on the session when there is one.
 */
export const LINUX_NUDGE_SCRIPT = [
	'title="$1"; body="$2"; app="$3"; link="$4"',
	'action=$(notify-send --app-name=Orchestrator.inc --wait --action=default=Open --action=open=Open -- "$title" "$body" 2>/dev/null) || { notify-send --app-name=Orchestrator.inc -- "$title" "$body"; exit 0; }',
	'[ -n "$action" ] || exit 0',
	'if [ -n "$link" ]; then exec "$app" "$link"; else exec "$app"; fi',
].join("\n");

export function createLinuxNudgeScheduler(deps: { run: RunCommand; appPath: string }): NudgeScheduler {
	const cancel = async () => {
		try {
			await deps.run("systemctl", ["--user", "stop", `${NUDGE_LINUX_UNIT}.timer`, `${NUDGE_LINUX_UNIT}.service`], { timeoutMs: 5_000 });
			await deps.run("systemctl", ["--user", "reset-failed", `${NUDGE_LINUX_UNIT}.service`], { timeoutMs: 5_000 });
		} catch { /* best effort */ }
	};
	return {
		async schedule(nudge) {
			await cancel();
			try {
				const result = await deps.run(
					"systemd-run",
					[
						"--user",
						`--unit=${NUDGE_LINUX_UNIT}`,
						`--on-calendar=${systemdCalendar(nudge.sendAtMs)}`,
						"--timer-property=AccuracySec=1min",
						"--collect",
						"/bin/sh", "-c", LINUX_NUDGE_SCRIPT, "ao-next-day-nudge",
						nudge.title, nudge.body, deps.appPath, nudge.link ?? "",
					],
					{ timeoutMs: 10_000 },
				);
				return result.code === 0 ? "scheduled" : "failed";
			} catch (error) {
				// No systemd-run on this machine (ENOENT): nothing to schedule with.
				return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "unsupported" : "failed";
			}
		},
		cancel,
	};
}

// ---------------------------------------------------------------- macOS (APNs)

export function createApnsNudgeScheduler(deps: {
	fetch: typeof fetch;
	/** The nudge sender's base URL; empty disables the scheduler. */
	apiUrl: string;
	installId: string;
	/** The APNs device token, or undefined when registration failed (for example an unsigned build). */
	deviceToken: () => Promise<string | undefined>;
}): NudgeScheduler {
	const base = deps.apiUrl.replace(/\/+$/, "");
	return {
		async schedule(nudge) {
			const token = await deps.deviceToken();
			if (!base || !token) return "unsupported";
			try {
				const response = await deps.fetch(`${base}/v1/nudges/${encodeURIComponent(deps.installId)}`, {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						apnsToken: token,
						sendAt: new Date(nudge.sendAtMs).toISOString(),
						title: nudge.title,
						body: nudge.body,
						...(nudge.link ? { link: nudge.link } : {}),
					}),
					signal: AbortSignal.timeout(3_000),
				});
				return response.ok ? "scheduled" : "failed";
			} catch {
				return "failed";
			}
		},
		async cancel() {
			const token = await deps.deviceToken();
			if (!base || !token) return;
			try {
				await deps.fetch(`${base}/v1/nudges/${encodeURIComponent(deps.installId)}`, {
					method: "DELETE",
					headers: { "content-type": "application/json" },
					// The token proves the caller is this install, so an install id alone cannot cancel someone's nudge.
					body: JSON.stringify({ apnsToken: token }),
					signal: AbortSignal.timeout(3_000),
				});
			} catch { /* best effort */ }
		},
	};
}

// ---------------------------------------------------------------- Controller

/** What was scheduled at the last quit, kept so the next launch can report a return. */
export interface NudgeRecord {
	arm: NudgeArm;
	template: NudgeTemplateId;
	variant?: string;
	outcome: ScheduleOutcome | "holdout";
	sendAtMs: number;
	scheduledAtMs: number;
}

export interface NextDayNudgeDeps {
	installId: string;
	platform: NodeJS.Platform;
	scheduler: NudgeScheduler | null;
	readInstallCreatedMs: () => Promise<number | undefined>;
	readFacts: () => Promise<DayOneFacts>;
	readRecord: () => Promise<NudgeRecord | undefined>;
	writeRecord: (record: NudgeRecord | undefined) => Promise<void>;
	/** Sends one analytics event; the caller drops it when analytics are off. */
	track: (event: string, properties: Record<string, unknown>) => Promise<void>;
	now: () => number;
	log?: (message: string, error?: unknown) => void;
}

export function createNextDayNudge(deps: NextDayNudgeDeps) {
	let scheduling: Promise<void> | null = null;
	return {
		/** On every launch (and on macOS when the window comes back): cancel the pending nudge and report the return. */
		async onReturn(): Promise<void> {
			await scheduling?.catch(() => undefined);
			await deps.scheduler?.cancel();
			const record = await deps.readRecord().catch(() => undefined);
			if (!record) return;
			await deps.writeRecord(undefined).catch(() => undefined);
			const now = deps.now();
			await deps.track(NUDGE_RETURNED_EVENT, {
				nudge_arm: record.arm,
				nudge_template: record.template,
				...(record.variant ? { nudge_variant: record.variant } : {}),
				nudge_outcome: record.outcome,
				nudge_due_at: new Date(record.sendAtMs).toISOString(),
				nudge_was_due: now >= record.sendAtMs,
				hours_since_quit: Math.round(((now - record.scheduledAtMs) / 3_600_000) * 10) / 10,
			}).catch(() => undefined);
		},
		/** On a first-day quit (or hide to tray). Never throws. */
		onLeave(trigger: "quit" | "hidden_to_tray"): Promise<void> {
			scheduling = (async () => {
				const now = deps.now();
				const installCreatedMs = await deps.readInstallCreatedMs().catch(() => undefined);
				if (!nudgeEligible(installCreatedMs, now)) return;
				const arm = nudgeArm(deps.installId);
				const facts = await deps.readFacts().catch(() => ({}) as DayOneFacts);
				// Only macOS sends the text off the machine (to the APNs sender).
				const rendered = renderNudge(facts, undefined, { localOnly: deps.platform !== "darwin", installId: deps.installId });
				const nudge: ScheduledNudge = { ...rendered, sendAtMs: nudgeSendAt(now) };
				let outcome: NudgeRecord["outcome"] = "holdout";
				if (arm === "treatment") outcome = deps.scheduler ? await deps.scheduler.schedule(nudge) : "unsupported";
				await deps.writeRecord({ arm, template: rendered.template, variant: rendered.variant, outcome, sendAtMs: nudge.sendAtMs, scheduledAtMs: now }).catch(() => undefined);
				await deps.track(NUDGE_SCHEDULED_EVENT, {
					nudge_arm: arm,
					nudge_template: rendered.template,
					nudge_variant: rendered.variant,
					nudge_outcome: outcome,
					nudge_trigger: trigger,
					nudge_due_at: new Date(nudge.sendAtMs).toISOString(),
					hours_until_due: Math.round(((nudge.sendAtMs - now) / 3_600_000) * 10) / 10,
				}).catch(() => undefined);
			})().catch((error) => deps.log?.("next-day nudge scheduling failed", error));
			return scheduling;
		},
	};
}
