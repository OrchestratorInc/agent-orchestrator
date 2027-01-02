// Lending this computer's screen to the person's own Cloud sessions
// (docs/adr/0010-lend-to-cloud-sessions.md). The app dials out to AO Cloud
// and keeps one socket open; AO Cloud forwards each step a session asks for.
// Everything that decides whether a step runs lives here, on the lending
// computer: the row, the grant, its apps and budget, and the confirmations.
// AO Cloud and the sandbox can't switch any of it on or widen it.
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import {
	batchSteps, CLICK_TOOLS, consequentialLabel, type ElementInfo, isPressable, isSecretField, isTextField, KEY_TOOLS, LEND_TOOLS, namedElement, otherSelector, parseElements, planCall,
	readsIn, ScopeRefusal, type Snapshot, TEXT_TOOLS, tokenSnapshot, windowIdOf, type WindowRef,
} from "./cloud-lend-scope";
import type { TrayMessageKey } from "./tray-catalog.generated";

export type LendRows = { screen: boolean; browser: boolean };

export type GrantChoice = "once" | "minutes" | "task" | "deny";

/** What a step does, worded in the person's language when its card is shown. */
export type LendStep = {
	key: Exclude<Extract<TrayMessageKey, `cloudLend.step${string}`>, "cloudLend.stepInApp">;
	vars?: Record<string, string | number>;
	/** What a batch types and presses, in order. */
	parts?: LendStep[];
};

/** What the person is asked. */
export type LendCard =
	| { kind: "grant"; session: SessionRef; task: string; why: string; step: LendStep; app: string; sensitive: boolean }
	| { kind: "add-app"; session: SessionRef; why: string; step: LendStep; app: string; sensitive: boolean }
	| { kind: "budget"; session: SessionRef; used: number }
	| { kind: "confirm"; session: SessionRef; why: string; step: LendStep; app: string; reason: ConfirmReason; label?: string }
	| { kind: "sign-in"; session: SessionRef; why: string; app: string };

export type ConfirmReason = "submit" | "button" | "blob" | "point";

export type SessionRef = { id: string; title: string };

export type LendGrant = {
	grantId: string;
	sessionId: string;
	/** The one turn the person allowed it for. */
	turnId: string;
	capability: "screen";
	state: "active" | "paused" | "ended";
	scope: { apps: string[] };
	once?: boolean;
	expiresAt?: string;
	endsWithTurn: boolean;
	stepBudget: number;
	stepsUsed: number;
	task: string;
};

export type LendSocket = {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	on(event: "open", listener: () => void): void;
	on(event: "message", listener: (data: unknown) => void): void;
	on(event: "close", listener: (code: number, reason: unknown) => void): void;
	on(event: "error", listener: (error: Error) => void): void;
};

export type CloudLendDeps = {
	/** The control plane's base URL (https://…), or null when signed out. */
	controlPlane(): Promise<string | null>;
	/** This computer's lend device and its token, or null before it registers. */
	device(): Promise<{ deviceId: string; token: string } | null>;
	name(): string;
	rows(): LendRows;
	connect(url: string, headers: Record<string, string>): LendSocket;
	/** Shows a card and resolves with the person's answer; aborts close it. */
	ask(card: Extract<LendCard, { kind: "grant" }>, signal: AbortSignal): Promise<GrantChoice>;
	confirm(card: Exclude<LendCard, { kind: "grant" }>, signal: AbortSignal): Promise<boolean>;
	/** The daemon's lent computer-use routes, as for 0009's screen steps. */
	computerUse(route: "tools" | "call", hostId: string, body: unknown, signal: AbortSignal): Promise<unknown>;
	/** AO Cloud revoked this computer's token (4003): forget it, rows off. */
	revoked(): void;
	/** Sessions using this computer now, for the menu-bar "In use" item. */
	inUse(sessions: SessionRef[]): void;
	/** The socket's state, for Settings. */
	state?(state: "connected" | "unreachable" | "no-key" | "off"): void;
	now?(): number;
	newId?(): string;
	log?(message: string, error?: unknown): void;
};

export const STEP_BUDGET = 30;
export const GRANT_MINUTES = 15;
/** How long the person has to sign in themselves. Under the 10 minutes ao-worker waits for a step. */
export const SIGN_IN_MINUTES = 9;
export const SIGN_IN_TOOL = {
	name: "request_sign_in",
	description: "Pause everything Cloud sessions see and do on this computer while the person signs in to an app, site or tool themselves. Never ask for, type or read a password or code.",
	inputSchema: { type: "object", properties: { app: { type: "string", description: "What to sign in to, as the person knows it." } }, required: ["app"] },
};
/** Version 2: a step runs only on AO Cloud's `go`, and every call names its turn. An older AO Cloud refuses it. */
const PROTOCOL_VERSION = 2;
/** How long AO Cloud has to show that the agent still waits, once the person allowed its step. */
const GO_WAIT_MS = 10_000;
const CLOSE_REPLACED = 4001;
const CLOSE_REVOKED = 4003;
const MAX_RESULT_BYTES = 1 << 20;
const MAX_IMAGE_BASE64 = Math.ceil((10 * 1024 * 1024) / 3) * 4;
/** Out-of-scope attempts in one grant before it pauses (a tripwire). */
const OUT_OF_SCOPE_TRIPWIRE = 3;
/** Window reads remembered per session, to place element tokens and indexes. */
const KEEP_SNAPSHOTS = 64;
const KEEP_SNAPSHOT_SESSIONS = 20;
/** The launch_app arguments a lent screen takes: an app, never a file, URL or command line. */
const LAUNCH_KEYS = new Set(["bundle_id", "name", "app", "activate", "background", "timeout_ms"]);

/**
 * Apps never in a grant by default: password managers, mail, account and
 * security settings, and shells. A card for one shows a warning.
 */
const SENSITIVE_APPS = [
	"com.apple.terminal", "com.googlecode.iterm2", "dev.warp.warp-stable", "net.kovidgoyal.kitty",
	"com.github.wez.wezterm", "org.alacritty", "com.mitchellh.ghostty",
	"com.apple.systempreferences", "com.apple.settings", "com.apple.keychainaccess", "com.apple.passwords",
	"com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "com.dashlane.dashlanephonefinal",
	"com.apple.mail", "com.microsoft.outlook",
	"terminal", "iterm", "iterm2", "warp", "kitty", "wezterm", "alacritty", "ghostty",
	"system settings", "system preferences", "keychain access", "passwords",
	"1password", "1password 7", "bitwarden", "dashlane", "mail", "microsoft outlook", "outlook",
];

const MODIFIERS = new Set(["cmd", "command", "meta", "super", "win", "windows", "ctrl", "control", "alt", "option", "opt", "shift", "fn"]);
/** Keys that only move around or close something. */
const MOVE_KEYS = new Set(["tab", "escape", "esc", "up", "down", "left", "right", "arrowup", "arrowdown", "arrowleft", "arrowright", "uparrow", "downarrow", "leftarrow", "rightarrow", "home", "end", "pageup", "pagedown"]);
/** Select all, copy, find, undo and zoom, with Command or Control alone. */
const SAFE_CHORD_KEYS = new Set(["a", "c", "f", "z", "0", "=", "-"]);
/** Keys written as the character they type, which a card would show as nothing. */
const BLANK_KEYS: Record<string, string | undefined> = { " ": "space", "\n": "return", "\r": "return", "\t": "tab" };
/** Keys that edit the text field they are pressed in, besides single characters. */
const EDIT_KEYS = new Set(["space", "backspace", "delete", "del", "forwarddelete"]);
/** Pings come every 25 seconds; after three missed ones the connection is dead. */
const SILENCE_MS = 80_000;
const ALIVE_CHECK_MS = 20_000;
/** Typed text a card shows whole; longer text shows its start and end. */
const TYPED_CHARS = 300;
const BATCH_TYPED_CHARS = 80;

export class LendRefusal extends Error {
	constructor(readonly status: "denied" | "failed" | "paused", readonly code: string, message: string) {
		super(message);
	}
}

type Call = {
	type: "call";
	callId: string;
	/** The turn that asks, as AO Cloud's database has it. */
	turnId: string;
	session: SessionRef;
	task?: string;
	capability: string;
	tool: string;
	arguments?: Record<string, unknown>;
	why: string;
};

type Running = { controller: AbortController; sessionId: string; turnId: string };

export function isSensitiveApp(app: string): boolean {
	return SENSITIVE_APPS.includes(app.trim().toLowerCase());
}

/** The app a tool's arguments name directly (launch_app). */
function namedApp(args: Record<string, unknown>): string | undefined {
	for (const key of ["bundle_id", "name", "app"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function windowsOf(result: unknown): Record<string, unknown>[] {
	const body = (result as { result?: unknown })?.result ?? result;
	const windows = (body as { windows?: unknown })?.windows;
	return Array.isArray(windows) ? windows.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
}

const APP_KEYS = ["bundle_id", "bundleId", "app_bundle_id", "app_name", "appName", "app", "owner_name", "ownerName"];

/** Every name a window's app goes by (bundle ID, then display name), so a grant for either covers it. */
function windowAppNames(window: Record<string, unknown>): string[] {
	return APP_KEYS.map((key) => window[key])
		.filter((value): value is string => typeof value === "string" && !!value.trim())
		.map((value) => value.trim());
}

/** A window's app: its bundle ID when the driver gives one, else its name. */
export function windowApp(window: Record<string, unknown>): string | undefined {
	return windowAppNames(window)[0];
}

function appMatches(granted: string[], app: string | string[]): boolean {
	const wanted = (Array.isArray(app) ? app : [app]).map((name) => name.toLowerCase());
	return granted.some((entry) => wanted.includes(entry.toLowerCase()));
}

/** What a step acts on, resolved on this computer. */
type Resolved = {
	/** The app, as shown to the person and kept in the grant. */
	app?: string;
	/** Every name of that app, so a grant for its bundle ID or its name covers it. */
	names: string[];
	/** The label of a button the step clicks that sends, pays or deletes something. */
	button?: string;
	/** It clicks or drags somewhere in a window whose last read shows no elements. */
	unseen?: boolean;
	/** It presses or types something that may send, confirm or delete. */
	commits?: boolean;
	/** The reads its element numbers and points were checked against. */
	reads?: { window?: WindowRef; read?: Snapshot }[];
	/** How many of the grant's steps it takes: a batch counts each of its actions. */
	steps?: number;
};

/** Everything a key step presses, modifiers first, however it names them. */
function chord(args: Record<string, unknown>): unknown[] {
	return [args.modifier, args.modifiers, args.keys, args.key].flat().filter((key) => key !== undefined && key !== null);
}

/** A key step's combination as its card shows it, or undefined when a card can't show all of it. */
function chordName(args: Record<string, unknown>): string | undefined {
	const names = chord(args).map((key) => (typeof key === "string" ? BLANK_KEYS[key] ?? key : ""));
	const name = names.join("+");
	return names.length && name.length <= 80 && names.every((part) => /^[^\p{C}\p{Z}]+( [^\p{C}\p{Z}]+)*$/u.test(part)) ? name : undefined;
}

/**
 * Whether a key press may send, confirm or delete. Only keys known to do no
 * such thing pass: moving around, the safe chords, and editing in a text field.
 */
function keyCommits(args: Record<string, unknown>, element?: ElementInfo): boolean {
	const names = chord(args).flatMap((key) => (typeof key === "string" ? key.toLowerCase().split("+") : [""]))
		.map((name) => (name.trim().length > 1 ? name.replace(/[\s_-]/g, "") : name.trim()));
	const keys = names.filter((name) => !MODIFIERS.has(name));
	const modifiers = names.filter((name) => MODIFIERS.has(name));
	// More than one other key is a modifier under a name not known here.
	const [key] = keys;
	if (keys.length !== 1 || !key) return true;
	if (modifiers.some((name) => name !== "shift")) {
		return !(modifiers.length === 1 && /^(cmd|command|meta|super|ctrl|control)$/.test(modifiers[0]) && SAFE_CHORD_KEYS.has(key));
	}
	if (MOVE_KEYS.has(key)) return false;
	return !element || !isTextField(element) || !(Array.from(key).length === 1 || EDIT_KEYS.has(key));
}

/** Keys and text that may commit something (send, submit, delete): always confirmed. */
export function commitsSomething(tool: string, args: Record<string, unknown>, element?: ElementInfo): boolean {
	if (KEY_TOOLS.has(tool)) return keyCommits(args, element);
	if (TEXT_TOOLS.has(tool)) {
		const text = typeof args.text === "string" ? args.text : typeof args.value === "string" ? args.value : "";
		// A line break or tab leaves the field, and a space presses a button.
		return /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) || (!!element && isPressable(element) && /\s/.test(text));
	}
	// Steps are read as the tool they run as: {"tool": "return"} presses Return.
	if (tool === "run_steps") return batchSteps(args).some((step) => commitsSomething(step.tool, step.args));
	return false;
}

/** A long run of characters with no spaces and high entropy: a token, key or pasted secret. */
export function looksLikeBlob(tool: string, args: Record<string, unknown>): boolean {
	const texts: string[] = [];
	const collect = (name: string, value: Record<string, unknown>) => {
		if ((name === "type_text" || name === "set_value") && typeof (value.text ?? value.value) === "string") {
			texts.push(String(value.text ?? value.value));
		}
	};
	collect(tool, args);
	if (tool === "run_steps") for (const step of batchSteps(args)) collect(step.tool, step.args);
	return texts.some((text) => {
		for (const word of text.split(/\s+/)) {
			if (word.length < 32) continue;
			const counts = new Map<string, number>();
			for (const char of word) counts.set(char, (counts.get(char) ?? 0) + 1);
			let entropy = 0;
			for (const count of counts.values()) entropy -= (count / word.length) * Math.log2(count / word.length);
			if (entropy >= 4) return true;
		}
		return false;
	});
}

function describeStep(tool: string, args: Record<string, unknown>, button?: string, point?: boolean, typedChars = TYPED_CHARS): LendStep {
	switch (tool) {
		case "type_text": case "set_value": {
			const chars = Array.from(String(args.text ?? args.value ?? ""));
			if (chars.length <= typedChars) return { key: "cloudLend.stepType", vars: { text: JSON.stringify(chars.join("")) } };
			const half = Math.floor(typedChars / 2);
			return { key: "cloudLend.stepTypeLong", vars: {
				start: JSON.stringify(chars.slice(0, half).join("")), end: JSON.stringify(chars.slice(-half).join("")), count: chars.length,
			} };
		}
		case "press_key": case "hotkey": return { key: "cloudLend.stepPress", vars: { key: chordName(args) ?? "" } };
		case "click": return button ? { key: point ? "cloudLend.stepClickPoint" : "cloudLend.stepClickButton", vars: { label: button } } : { key: "cloudLend.stepClick" };
		case "double_click": return { key: "cloudLend.stepDoubleClick" };
		case "right_click": return { key: "cloudLend.stepRightClick" };
		case "scroll": return { key: "cloudLend.stepScroll" };
		case "drag": return { key: "cloudLend.stepDrag" };
		case "launch_app": return { key: "cloudLend.stepOpen", vars: { app: namedApp(args) ?? "" } };
		case "bring_to_front": return { key: "cloudLend.stepFront" };
		case "get_window_state": return { key: "cloudLend.stepLook" };
		case "list_windows": return { key: "cloudLend.stepWindows" };
		default: return {
			key: "cloudLend.stepBatch", vars: { count: Array.isArray(args.steps) ? args.steps.length : 0 },
			parts: batchSteps(args).filter((step) => TEXT_TOOLS.has(step.tool) || KEY_TOOLS.has(step.tool))
				.map((step) => describeStep(step.tool, step.args, undefined, false, BATCH_TYPED_CHARS)),
		};
	}
}

export function startCloudLend(deps: CloudLendDeps) {
	const now = () => deps.now?.() ?? Date.now();
	const newId = () => deps.newId?.() ?? crypto.randomUUID();
	const grants = new Map<string, LendGrant>();
	const strikes = new Map<string, number>();
	const snapshots = new Map<string, Map<string, Snapshot>>();
	const seen = new Set<string>();
	const running = new Map<string, Running>();
	const sessions = new Map<string, SessionRef>();
	/** Sessions the person allowed one step in this turn: they may ask for a sign-in too. */
	const allowedOnce = new Map<string, string>();
	/** Steps ready to run that wait for AO Cloud's go. */
	const goes = new Map<string, (proof: unknown) => void>();
	// One card at a time per session: a second step waits for the first answer.
	const asking = new Map<string, Promise<unknown>>();
	/** The step whose sign-in the person is doing now. While set, no other step runs. */
	let signingIn: string | undefined;
	let socket: LendSocket | undefined;
	let deviceId = "";
	let connected = false;
	let stopped = false;
	let generation = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let backoff = 1_000;
	let alive: ReturnType<typeof setInterval> | undefined;
	let heardAt = 0;

	const ranOn = (app?: string) => ({ deviceId, name: deps.name(), ...(app ? { app } : {}) });

	const send = (message: unknown) => {
		if (socket && connected) socket.send(`${JSON.stringify(message)}\n`);
	};

	const live = (grant: LendGrant) =>
		grant.state === "active" && (!grant.expiresAt || Date.parse(grant.expiresAt) > now());

	const publishInUse = () => {
		const using = new Map<string, SessionRef>();
		for (const run of running.values()) {
			const session = sessions.get(run.sessionId);
			if (session) using.set(session.id, session);
		}
		for (const grant of grants.values()) {
			const session = sessions.get(grant.sessionId);
			if (live(grant) && session) using.set(session.id, session);
		}
		deps.inUse([...using.values()]);
	};

	const reportGrant = (grant: LendGrant) => {
		send({ type: "grant", grant });
		if (grant.state === "ended") grants.delete(grant.grantId);
		publishInUse();
	};

	const endGrant = (grant: LendGrant) => {
		grant.state = "ended";
		strikes.delete(grant.grantId);
		reportGrant(grant);
	};

	const sessionGrant = (call: Call) =>
		[...grants.values()].find((grant) => grant.sessionId === call.session.id && grant.turnId === call.turnId && live(grant));

	/** Ends a session's steps and grants: those of one turn, of every turn but one, or all. */
	const endTurns = (sessionId: string, ended: (turnId: string) => boolean) => {
		const refusal = new LendRefusal("failed", "LOCAL_STOPPED", "The turn that asked for this step ended.");
		for (const run of running.values()) if (run.sessionId === sessionId && ended(run.turnId)) run.controller.abort(refusal);
		const once = allowedOnce.get(sessionId);
		if (once !== undefined && ended(once)) allowedOnce.delete(sessionId);
		for (const grant of [...grants.values()]) if (grant.sessionId === sessionId && ended(grant.turnId)) endGrant(grant);
	};

	/**
	 * Waits for proof that the agent still waits for this step. The code is made
	 * after the person's answer and only the waiting agent can return it, so an
	 * answer given after the agent was killed or cut off runs nothing.
	 */
	const waitForGo = async (call: Call, signal: AbortSignal): Promise<void> => {
		if (signal.aborted) throw signal.reason;
		const proof = crypto.randomUUID();
		const askedAt = now();
		const gone = new LendRefusal("failed", "LOCAL_STOPPED", "The agent no longer waits for this step, so it didn't run.");
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				timer = setTimeout(() => reject(gone), GO_WAIT_MS);
				goes.set(call.callId, (given) => {
					if (given !== proof) return;
					// The timer stands still while the computer sleeps; the clock doesn't.
					const waited = now() - askedAt;
					if (waited >= 0 && waited < GO_WAIT_MS) resolve();
					else reject(gone);
				});
				send({ type: "ready", callId: call.callId, proof });
			});
		} finally {
			clearTimeout(timer);
			goes.delete(call.callId);
		}
		if (signal.aborted) throw signal.reason;
	};

	const abortSteps = (refusal: LendRefusal, except?: string) => {
		for (const [callId, run] of running) if (callId !== except) run.controller.abort(refusal);
	};

	const stopAll = (message: string) => {
		const refusal = new LendRefusal("failed", "LOCAL_STOPPED", message);
		abortSteps(refusal);
		allowedOnce.clear();
		for (const grant of [...grants.values()]) endGrant(grant);
	};

	const oneAtATime = async <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
		while (asking.has(sessionId)) await asking.get(sessionId)?.catch(() => undefined);
		const pending = task();
		asking.set(sessionId, pending);
		try {
			return await pending;
		} finally {
			if (asking.get(sessionId) === pending) asking.delete(sessionId);
		}
	};

	const waitForPerson = async <T>(call: Call, signal: AbortSignal, ask: () => Promise<T>): Promise<T> => {
		send({ type: "progress", callId: call.callId, state: "waiting_for_person" });
		let answer: T;
		try {
			answer = await ask();
		} finally {
			send({ type: "progress", callId: call.callId, state: "running" });
		}
		// A Stop, a row turned off or a lost connection while the card was
		// open wins over the answer: nothing is granted after it.
		if (signal.aborted) throw signal.reason;
		return answer;
	};

	/** The window reads a session took, newest last, to place its element tokens and indexes. */
	const snapshotsOf = (sessionId: string) => {
		let known = snapshots.get(sessionId);
		if (!known) {
			known = new Map();
			snapshots.set(sessionId, known);
			for (const oldest of [...snapshots.keys()].slice(0, Math.max(0, snapshots.size - KEEP_SNAPSHOT_SESSIONS))) snapshots.delete(oldest);
		}
		return known;
	};

	/** Remembers the window reads in a step's result: which window each snapshot is, and its elements. */
	const rememberReads = (sessionId: string, raw: unknown) => {
		const known = snapshotsOf(sessionId);
		for (const read of readsIn((raw as { result?: unknown })?.result)) {
			const pid = windowIdOf(read.pid) as string;
			const windowId = windowIdOf(read.window_id) as string;
			let elements = parseElements(read);
			if (elements && typeof read.tree_markdown !== "string" && !Array.isArray(read.elements)) {
				// A diff only names what changed: lay it over the window's last read.
				const last = [...known.values()].reverse().find((item) => item.pid === pid && item.windowId === windowId);
				elements = new Map([...(last?.elements ?? []), ...elements]);
			}
			known.delete(read.snapshot_id as string);
			known.set(read.snapshot_id as string, { pid, windowId, elements });
			for (const oldest of [...known.keys()].slice(0, Math.max(0, known.size - KEEP_SNAPSHOTS))) known.delete(oldest);
		}
	};

	const lastRead = (known: Map<string, Snapshot>, window: WindowRef | undefined): Snapshot | undefined => window && [...known.values()].reverse().find((item) =>
		(!window.pid || item.pid === window.pid) && (!window.windowId || item.windowId === window.windowId));

	/** The element an action points at, from the read its token or index came from. */
	const elementOf = (known: Map<string, Snapshot>, token: string | undefined, index: number | undefined, window: WindowRef | undefined): ElementInfo | undefined => {
		if (token) {
			const snapshot = tokenSnapshot(token);
			return snapshot ? known.get(snapshot)?.elements?.get(Number(token.split(":")[1])) : undefined;
		}
		return index === undefined ? undefined : lastRead(known, window)?.elements?.get(index);
	};

	/**
	 * What a step acts on, resolved on this computer, never taken from AO
	 * Cloud: every window it names in any form, the one app they're all in,
	 * and the elements it types into or clicks.
	 */
	const resolveCall = async (call: Call, args: Record<string, unknown>, signal: AbortSignal): Promise<Resolved> => {
		if (call.tool === "launch_app") {
			const extra = Object.keys(args).filter((key) => !LAUNCH_KEYS.has(key));
			if (extra.length) throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `launch_app on a lent screen opens an app by bundle_id or name only, not ${extra.join(", ")}.`);
			if (["bundle_id", "name", "app"].filter((key) => args[key] !== undefined && args[key] !== null).length > 1) {
				throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", "Name the app to open once, with bundle_id or name.");
			}
			const app = namedApp(args);
			if (!app) throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", "Name the app to open with bundle_id or name.");
			// A bundle ID can end in .app (com.example.app); a name that does is a file.
			if (/[/\\:]/.test(app) || (typeof args.bundle_id !== "string" && /\.app$/i.test(app))) {
				throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", "launch_app on a lent screen opens an app by bundle_id or name only, not a path, file or link.");
			}
			return { app, names: [app] };
		}
		const plan = planCall(call.tool, args);
		if (call.tool === "list_windows") return { names: [] };
		const known = snapshotsOf(call.session.id);
		const refs = [...plan.windows];
		for (const snapshot of plan.tokens) {
			const read = known.get(snapshot);
			if (!read) throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `Element tokens from ${snapshot} aren't from a window this session read here; read the window again with get_window_state.`);
			refs.push({ pid: read.pid, windowId: read.windowId });
		}
		const listed = windowsOf(await deps.computerUse("call", "cloud", { tool: "list_windows", arguments: {}, sessionId: `cloud-${call.session.id}` }, signal));
		let app: string | undefined;
		let names: string[] = [];
		for (const ref of refs) {
			const window = listed.find((item) => (ref.windowId ? windowIdOf(item.window_id) === ref.windowId : windowIdOf(item.pid) === ref.pid));
			if (!window || (ref.pid && windowIdOf(window.pid) !== ref.pid)) {
				throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", "No open window has that pid and window_id; list the windows again.");
			}
			if (windowIdOf(window.pid) === String(process.pid)) {
				throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", "Cloud sessions never see or use Orchestrator's own windows on a lent screen: the person answers there.");
			}
			const windowNames = windowAppNames(window);
			if (!windowNames.length) throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", "This computer can't tell which app that window belongs to.");
			if (app && !appMatches(names, windowNames)) {
				throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `One step acts in one app; this one names windows in ${app} and ${windowNames[0]}.`);
			}
			app ??= windowNames[0];
			names = [...new Set([...names, ...windowNames])];
		}
		let button: string | undefined;
		let unseen = false;
		let commits = false;
		const reads: Resolved["reads"] = [];
		for (const action of plan.actions) {
			const other = otherSelector(action);
			if (other) throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${action.tool}: point at the element once, with its element_token, not also with ${other}.`);
			if (KEY_TOOLS.has(action.tool) && !chordName(action.args)) {
				throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${action.tool}: name the keys as short text the person can read, such as key "v" with modifiers ["cmd"].`);
			}
			if (TEXT_TOOLS.has(action.tool)) {
				const texts = [action.args.text, action.args.value].filter((value) => value !== undefined && value !== null);
				if (texts.length !== 1 || typeof texts[0] !== "string") {
					throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${action.tool}: give the text once, as a string in ${action.tool === "type_text" ? "text" : "value"}.`);
				}
			}
			// A pid alone names no window when its app has several open.
			const oneWindow = action.window?.windowId || listed.filter((item) => windowIdOf(item.pid) === action.window?.pid).length === 1;
			const window = oneWindow ? action.window : undefined;
			const element = elementOf(known, action.token, action.index, window);
			if (!action.token && (action.index !== undefined || CLICK_TOOLS.has(action.tool) || action.tool === "drag")) reads.push({ window, read: lastRead(known, window) });
			if (!element && (TEXT_TOOLS.has(action.tool) || action.token || action.index !== undefined)) {
				throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${action.tool}: this computer can't tell which element that is. Read the window with get_window_state and use an element_token from it.`);
			}
			commits ||= commitsSomething(action.tool, action.args, element);
			if (CLICK_TOOLS.has(action.tool)) button ??= consequentialLabel(namedElement(action.args));
			if (action.tool === "drag" || (!element && CLICK_TOOLS.has(action.tool))) {
				// Nothing read says what is there, so it always asks, and names a button there that sends or pays.
				const read = lastRead(known, window);
				if (!read) {
					throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${action.tool}: this computer doesn't know what is there. Read that window by pid and window_id with get_window_state first, and use an element_token from it if you can.`);
				}
				unseen = true;
				if (action.tool !== "drag") for (const item of read.elements?.values() ?? []) button ??= consequentialLabel(item);
			}
			if (!element) continue;
			if ((TEXT_TOOLS.has(action.tool) || KEY_TOOLS.has(action.tool)) && isSecretField(element)) {
				throw new ScopeRefusal("LOCAL_SECRET_FIELD", "That field takes a password, PIN or one-time code. Cloud sessions never type into one. Use request_sign_in so the person signs in themselves.");
			}
			if (CLICK_TOOLS.has(action.tool)) button ??= consequentialLabel(element);
		}
		return { app, names, button, unseen, commits, reads, steps: Math.max(1, plan.actions.length) };
	};

	const outOfScope = (grant: LendGrant, message: string): never => {
		const count = (strikes.get(grant.grantId) ?? 0) + 1;
		strikes.set(grant.grantId, count);
		if (count >= OUT_OF_SCOPE_TRIPWIRE) {
			// Repeated attempts to leave the allowlist pause the grant: the
			// next step needs the person again.
			endGrant(grant);
			throw new LendRefusal("denied", "LOCAL_OUT_OF_SCOPE", `${message} This grant ended after repeated attempts outside its apps.`);
		}
		throw new LendRefusal("denied", "LOCAL_OUT_OF_SCOPE", message);
	};

	/** Finds or asks for the grant this step runs under, checks it covers the step, and counts the step. */
	const admit = async (call: Call, args: Record<string, unknown>, resolved: Resolved, signal: AbortSignal): Promise<LendGrant> => {
		if (signal.aborted) throw signal.reason;
		const { app, names, button, unseen, commits, steps = 1 } = resolved;
		if (steps > STEP_BUDGET) throw new LendRefusal("denied", "LOCAL_BUDGET_EXHAUSTED", `One call takes at most ${STEP_BUDGET} steps.`);
		const step = describeStep(call.tool, args, button, unseen);
		let grant = sessionGrant(call);
		if (!grant) {
			if (!app && call.tool !== "list_windows") {
				throw new LendRefusal("denied", "LOCAL_OUT_OF_SCOPE", "Name the window's app (pid) or open one with launch_app first, so the person can allow that app.");
			}
			const choice = await waitForPerson(call, signal, () => deps.ask({
				kind: "grant", session: call.session, task: call.task ?? "", why: call.why, step,
				app: app ?? "", sensitive: names.some(isSensitiveApp),
			}, signal));
			if (choice === "deny") throw new LendRefusal("denied", "LOCAL_GRANT_DENIED", "The person didn't allow this step on their computer.");
			grant = {
				grantId: newId(), sessionId: call.session.id, turnId: call.turnId, capability: "screen", state: "active",
				scope: { apps: app ? [app] : [] }, endsWithTurn: true,
				stepBudget: choice === "once" ? steps : STEP_BUDGET, stepsUsed: 0, task: call.task ?? "",
				...(choice === "once" ? { once: true } : {}),
				...(choice === "minutes" ? { expiresAt: new Date(now() + GRANT_MINUTES * 60_000).toISOString() } : {}),
			};
			// "Once" stays out of the grants, so nothing else can use it if this step doesn't run.
			if (!grant.once) {
				grants.set(grant.grantId, grant);
				reportGrant(grant);
			}
		} else if (app && !appMatches(grant.scope.apps, names)) {
			const allowed = await waitForPerson(call, signal, () => deps.confirm({
				kind: "add-app", session: call.session, why: call.why, step, app, sensitive: names.some(isSensitiveApp),
			}, signal));
			if (!allowed) outOfScope(grant, `The person didn't allow ${app} for this session.`);
			if (!live(grant)) throw new LendRefusal("failed", "LOCAL_STOPPED", "The grant ended while the person was asked.");
			grant.scope.apps.push(app);
			reportGrant(grant);
		}
		if (grant.stepsUsed + steps > grant.stepBudget) {
			const more = await waitForPerson(call, signal, () => deps.confirm({ kind: "budget", session: call.session, used: grant.stepsUsed }, signal));
			if (!more) {
				endGrant(grant);
				throw new LendRefusal("denied", "LOCAL_BUDGET_EXHAUSTED", `This session used its ${grant.stepBudget} steps on the person's computer.`);
			}
			grant.stepBudget += STEP_BUDGET;
		}
		const reason: ConfirmReason | undefined = commits ? "submit" : button ? "button" : looksLikeBlob(call.tool, args) ? "blob" : unseen ? "point" : undefined;
		if (reason) {
			const allowed = await waitForPerson(call, signal, () => deps.confirm({
				kind: "confirm", session: call.session, why: call.why, step, app: app ?? "", reason, ...(button ? { label: button } : {}),
			}, signal));
			if (!allowed) throw new LendRefusal("denied", "LOCAL_CONFIRMATION_DENIED", "The person didn't confirm this step.");
		}
		if (!live(grant)) throw new LendRefusal("failed", "LOCAL_STOPPED", "The grant ended while the person was asked.");
		grant.stepsUsed += steps;
		if (grant.once) {
			grant.state = "ended";
			allowedOnce.set(call.session.id, call.turnId);
		}
		reportGrant(grant);
		return grant;
	};

	/**
	 * The person signs in themselves while nothing here is seen or touched by a
	 * Cloud session. Only their Continue or Cancel shows they are done: ended
	 * any other way, they may still be typing, so every grant ends.
	 */
	const signIn = async (call: Call, args: Record<string, unknown>, signal: AbortSignal) => {
		const app = typeof args.app === "string" ? args.app.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 80) : "";
		if (!app) throw new LendRefusal("denied", "LOCAL_OUT_OF_SCOPE", "Name what the person signs in to with app.");
		const grant = sessionGrant(call);
		if (!grant && allowedOnce.get(call.session.id) !== call.turnId) throw new LendRefusal("denied", "LOCAL_OUT_OF_SCOPE", "Look at the app's window first, so the person can allow this session to use it.");
		signingIn = call.callId;
		abortSteps(new LendRefusal("paused", "LOCAL_SIGN_IN", "The person is signing in on this computer. Try again when they're done."), call.callId);
		snapshots.clear();
		let answered = false;
		try {
			const waited = AbortSignal.any([signal, AbortSignal.timeout(SIGN_IN_MINUTES * 60_000)]);
			const done = await waitForPerson(call, signal, async () => {
				const answer = await deps.confirm({ kind: "sign-in", session: call.session, why: call.why, app }, waited);
				answered = !waited.aborted;
				return answer;
			});
			if (!done || !answered) {
				allowedOnce.delete(call.session.id);
				if (answered && grant) endGrant(grant);
				throw new LendRefusal("denied", "LOCAL_SIGN_IN_CANCELLED", `The person didn't sign in to ${app}. Ask them in chat whether it is still needed.`);
			}
		} finally {
			if (!answered) for (const other of [...grants.values()]) endGrant(other);
			snapshots.clear();
			signingIn = undefined;
		}
		return { message: `The person finished with ${app}. Read its window again before you go on.` };
	};

	const toResult = (call: Call, app: string | undefined, raw: unknown) => {
		const answer = (raw ?? {}) as { result?: unknown; images?: { mimeType?: string; data?: string }[]; stepError?: string };
		const images = (answer.images ?? [])
			.filter((image) => typeof image.data === "string" && image.data.length <= MAX_IMAGE_BASE64)
			.map((image) => ({ mediaType: image.mimeType === "image/jpeg" ? "image/jpeg" : "image/png", data: image.data as string }));
		let result: unknown = answer.stepError ? { result: answer.result, stepError: answer.stepError } : answer.result ?? {};
		if (Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_RESULT_BYTES) result = { truncated: true, message: "The step's output was over 1 MiB." };
		return { callId: call.callId, status: "ok", ranOn: ranOn(app), result, images };
	};

	const filterWindows = (raw: unknown, grant: LendGrant): unknown => {
		const answer = raw as { result?: { windows?: unknown } };
		if (!answer?.result || !Array.isArray(answer.result.windows)) return raw;
		return {
			...answer,
			// Windows outside the grant show only which app they are, never
			// their titles, so the agent can name an app for the next card.
			result: { ...answer.result, windows: windowsOf(answer).flatMap((window) => {
				const app = windowApp(window);
				if (!app || windowIdOf(window.pid) === String(process.pid)) return [];
				if (appMatches(grant.scope.apps, windowAppNames(window))) return [window];
				return [{ pid: window.pid, window_id: window.window_id, app_name: app }];
			}) },
		};
	};

	const runCall = async (call: Call) => {
		const controller = new AbortController();
		running.set(call.callId, { controller, sessionId: call.session.id, turnId: call.turnId });
		sessions.set(call.session.id, call.session);
		// A session has one turn at a time, so a new one ends what the last one was allowed.
		endTurns(call.session.id, (turnId) => turnId !== call.turnId);
		publishInUse();
		const signal = controller.signal;
		const aborted = new Promise<never>((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
		aborted.catch(() => undefined);
		const args = { ...(call.arguments ?? {}) };
		delete args.session;
		let app: string | undefined;
		try {
			if (typeof call.turnId !== "string" || !call.turnId) throw new LendRefusal("failed", "LOCAL_STOPPED", "AO Cloud didn't say which turn asked for this step, so it didn't run.");
			if (call.capability !== "screen") throw new LendRefusal("failed", "LOCAL_ROW_OFF", `${deps.name()} lends only its screen.`);
			if (!deps.rows().screen) throw new LendRefusal("failed", "LOCAL_ROW_OFF", `${deps.name()} isn't lending its screen to Cloud sessions.`);
			if (call.tool === "tools") {
				const offered = await Promise.race([deps.computerUse("tools", "cloud", undefined, signal), aborted]);
				const tools = Array.isArray(offered) ? offered.filter((tool) => LEND_TOOLS.has(String((tool as { name?: unknown })?.name))) : [];
				return { callId: call.callId, status: "ok", ranOn: ranOn(), result: { tools: [...tools, SIGN_IN_TOOL] } };
			}
			if (signingIn) throw new LendRefusal("paused", "LOCAL_SIGN_IN", "The person is signing in on this computer. Try again when they're done.");
			if (call.tool === SIGN_IN_TOOL.name) {
				const result = await signIn(call, args, signal);
				return { callId: call.callId, status: "ok", ranOn: ranOn(), result };
			}
			const resolved = await Promise.race([resolveCall(call, args, signal), aborted]);
			app = resolved.app;
			const grant = await Promise.race([oneAtATime(call.session.id, () => admit(call, args, resolved, signal)), aborted]);
			await Promise.race([waitForGo(call, signal), aborted]);
			if (!grant.once && !live(grant)) throw new LendRefusal("failed", "LOCAL_STOPPED", "The grant ended before this step could run.");
			if (resolved.reads?.some(({ window, read }) => lastRead(snapshotsOf(call.session.id), window) !== read)) {
				throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", "That window was read again before this step ran. Check the latest read and send the step again.");
			}
			const raw = await Promise.race([
				deps.computerUse("call", "cloud", { tool: call.tool, arguments: args, sessionId: `cloud-${call.session.id}` }, signal),
				aborted,
			]);
			rememberReads(call.session.id, raw);
			return toResult(call, app, call.tool === "list_windows" ? filterWindows(raw, grant) : raw);
		} catch (error) {
			const refusal = error instanceof LendRefusal
				? error
				: error instanceof ScopeRefusal
				? new LendRefusal("denied", error.code, error.message)
				: new LendRefusal("failed", (error as { code?: string })?.code || "LOCAL_STEP_FAILED", (error as Error)?.message || "The step failed.");
			return {
				callId: call.callId, status: refusal.status,
				ranOn: ranOn(app),
				error: { code: refusal.code, message: refusal.message },
			};
		} finally {
			running.delete(call.callId);
			publishInUse();
		}
	};

	const handle = (message: Record<string, unknown>) => {
		switch (message.type) {
			case "hello-ok":
				backoff = 1_000;
				return;
			case "ping":
				return send({ type: "pong" });
			case "call": {
				const call = message as unknown as Call;
				if (typeof call.callId !== "string" || !call.session?.id || seen.has(call.callId)) return;
				seen.add(call.callId);
				void runCall(call).then((result) => send({ type: "result", result }));
				return;
			}
			case "cancel": {
				const run = running.get(String(message.callId));
				run?.controller.abort(new LendRefusal("failed", "LOCAL_STOPPED", "AO Cloud cancelled the step."));
				return;
			}
			case "go":
				goes.get(String(message.callId))?.(message.proof);
				return;
			case "turn-ended":
				// Without a turn, as when the session ended, everything of the session ends.
				endTurns(String(message.sessionId ?? ""), (turnId) => !message.turnId || turnId === message.turnId);
				return;
			case "hello-rejected":
				deps.log?.("[cloud-lend] AO Cloud rejected the hello", message.error);
				return;
		}
	};

	const cancelReconnect = () => {
		clearTimeout(retry);
		retry = undefined;
	};

	const scheduleReconnect = () => {
		if (stopped || retry) return;
		retry = setTimeout(connect, backoff);
		backoff = Math.min(backoff * 2, 30_000);
	};

	const connect = () => {
		cancelReconnect();
		const mine = ++generation;
		dial(mine).catch((error: unknown) => {
			deps.log?.("[cloud-lend] could not connect", error);
			if (mine !== generation) return;
			deps.state?.((error as { code?: string })?.code === "CLOUD_LEND_KEY_UNREADABLE" ? "no-key" : "unreachable");
			scheduleReconnect();
		});
	};

	const dial = async (mine: number) => {
		if (stopped || !deps.rows().screen) return;
		const [base, device] = await Promise.all([deps.controlPlane(), deps.device()]);
		if (mine !== generation || stopped || !deps.rows().screen) return;
		if (!device) return;
		if (!base) throw new AoError("CLOUD_LEND_NO_ADDRESS", "AO Cloud's address isn't known yet");
		const url = new URL("/api/cloud/v1/me/lend", base);
		const loopback = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
		if (url.protocol !== "https:" && !loopback) throw new AoError("CLOUD_LEND_INSECURE_ADDRESS", "the lending key goes only to an https address");
		url.protocol = loopback ? "ws:" : "wss:";
		const opened = deps.connect(url.toString(), { authorization: `Bearer ${device.token}` });
		socket = opened;
		deviceId = device.deviceId;
		let refused = false;
		opened.on("open", () => {
			if (socket !== opened) return;
			connected = true;
			heardAt = now();
			alive = setInterval(checkAlive, ALIVE_CHECK_MS);
			deps.state?.("connected");
			send({
				type: "hello", version: PROTOCOL_VERSION, deviceId: device.deviceId, name: deps.name(),
				rows: deps.rows(), grants: [],
			});
		});
		opened.on("message", (data) => {
			if (socket !== opened) return;
			heardAt = now();
			// Each frame holds whole lines of JSON.
			for (const line of String(data).split("\n")) {
				if (!line.trim()) continue;
				try {
					handle(JSON.parse(line) as Record<string, unknown>);
				} catch (error) {
					deps.log?.("[cloud-lend] bad message", error);
				}
			}
		});
		opened.on("error", (error) => {
			// AO Cloud answers 401 only for a key that was removed or replaced.
			refused ||= /server response: 401\b/.test(error.message);
			deps.log?.("[cloud-lend] socket error", error);
		});
		opened.on("close", (code) => {
			if (socket === opened) closed(refused ? CLOSE_REVOKED : code);
		});
	};

	const closed = (code?: number) => {
		socket = undefined;
		connected = false;
		clearInterval(alive);
		// Steps in flight can't report back, and the end of a turn may go
		// unheard until the next connection, so every grant ends here too.
		abortSteps(new LendRefusal("failed", "LOCAL_OFFLINE", "The connection to AO Cloud closed."));
		deps.state?.(code === CLOSE_REVOKED || code === CLOSE_REPLACED ? "off" : "unreachable");
		if (code === CLOSE_REVOKED) {
			stopAll("This computer was removed from Cloud lending.");
			deps.revoked();
			return;
		}
		// Another copy of the app took over this computer's socket.
		if (code === CLOSE_REPLACED) {
			stopAll("Another copy of Orchestrator is lending this computer's screen.");
			return;
		}
		stopAll("The connection to AO Cloud closed.");
		scheduleReconnect();
	};

	/** Redials a connection AO Cloud has gone quiet on, as after sleep: nothing else notices. */
	const checkAlive = () => {
		if (!socket || !connected || now() - heardAt < SILENCE_MS) return;
		const quiet = socket;
		closed();
		quiet.close(1000, "no pings");
	};

	connect();

	return {
		/** Rows or sign-in changed: reconnect, or stop lending. */
		update() {
			if (!deps.rows().screen) {
				stopAll(`${deps.name()} stopped lending its screen.`);
				generation++;
				cancelReconnect();
				backoff = 1_000;
				socket?.close(1000, "rows off");
				socket = undefined;
				connected = false;
				clearInterval(alive);
				deps.state?.("off");
				return;
			}
			if (socket && connected) {
				send({ type: "rows", rows: deps.rows() });
				return;
			}
			if (!socket) connect();
		},
		/** The menu-bar Stop: ends every grant and fails the steps in flight. */
		stopUse() {
			stopAll("The person stopped this session using their computer.");
		},
		grants: () => [...grants.values()],
		/** The computer woke up: check the connection now, or stop waiting to redial. */
		wake() {
			if (socket) checkAlive();
			else if (retry) connect();
		},
		dispose() {
			stopped = true;
			cancelReconnect();
			clearInterval(alive);
			stopAll(`${deps.name()} stopped lending its screen.`);
			socket?.close(1000, "quit");
			socket = undefined;
		},
	};
}
