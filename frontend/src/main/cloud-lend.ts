// Lending this computer's screen to the person's own Cloud sessions
// (docs/adr/0010-lend-to-cloud-sessions.md). The app dials out to AO Cloud
// and keeps one socket open; AO Cloud forwards each step a session asks for.
// Everything that decides whether a step runs lives here, on the lending
// computer: the row, the grant, its apps and budget, and the confirmations.
// AO Cloud and the sandbox can't switch any of it on or widen it.

export type LendRows = { screen: boolean; browser: boolean };

export type GrantChoice = "once" | "minutes" | "task" | "deny";

/** What the person is asked. */
export type LendCard =
	| { kind: "grant"; session: SessionRef; task: string; why: string; step: string; app: string; sensitive: boolean }
	| { kind: "add-app"; session: SessionRef; why: string; step: string; app: string; sensitive: boolean }
	| { kind: "budget"; session: SessionRef; used: number }
	| { kind: "confirm"; session: SessionRef; why: string; step: string; app: string; reason: ConfirmReason };

export type ConfirmReason = "submit" | "blob";

export type SessionRef = { id: string; title: string };

export type LendGrant = {
	grantId: string;
	sessionId: string;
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
	state?(state: "connected" | "unreachable" | "off"): void;
	now?(): number;
	newId?(): string;
	log?(message: string, error?: unknown): void;
};

export const STEP_BUDGET = 30;
export const GRANT_MINUTES = 15;
const PROTOCOL_VERSION = 1;
const CLOSE_REPLACED = 4001;
const CLOSE_REVOKED = 4003;
const MAX_RESULT_BYTES = 1 << 20;
const MAX_IMAGE_BASE64 = Math.ceil((10 * 1024 * 1024) / 3) * 4;
const MAX_SEEN_CALLS = 500;
/** Out-of-scope attempts in one grant before it pauses (a tripwire). */
const OUT_OF_SCOPE_TRIPWIRE = 3;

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

const COMMIT_KEYS = new Set(["return", "enter", "kp_enter", "keypadenter"]);

export class LendRefusal extends Error {
	constructor(readonly status: "denied" | "failed" | "paused", readonly code: string, message: string) {
		super(message);
	}
}

type Call = {
	type: "call";
	callId: string;
	session: SessionRef;
	task?: string;
	capability: string;
	tool: string;
	arguments?: Record<string, unknown>;
	why: string;
};

type Running = { controller: AbortController; sessionId: string };

export function isSensitiveApp(app: string): boolean {
	return SENSITIVE_APPS.includes(app.trim().toLowerCase());
}

/** The app a tool's arguments name directly (launch_app). */
function namedApp(args: Record<string, unknown>): string | undefined {
	for (const key of ["bundle_id", "name", "app"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return value.trim().replace(/\/+$/, "").split("/").pop()?.replace(/\.app$/i, "");
	}
	return undefined;
}

function windowsOf(result: unknown): Record<string, unknown>[] {
	const body = (result as { result?: unknown })?.result ?? result;
	const windows = (body as { windows?: unknown })?.windows;
	return Array.isArray(windows) ? windows.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
}

/** A window's app: its bundle ID when the driver gives one, else its name. */
export function windowApp(window: Record<string, unknown>): string | undefined {
	for (const key of ["bundle_id", "bundleId", "app_bundle_id", "app_name", "appName", "app", "owner_name", "ownerName"]) {
		const value = window[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function appMatches(granted: string[], app: string): boolean {
	const wanted = app.toLowerCase();
	return granted.some((entry) => entry.toLowerCase() === wanted);
}

/** Keys and text that commit something (send, submit): always confirmed. */
export function commitsSomething(tool: string, args: Record<string, unknown>): boolean {
	if (tool === "press_key" || tool === "hotkey") {
		const keys = [args.key, ...(Array.isArray(args.keys) ? args.keys : [])]
			.filter((key): key is string => typeof key === "string")
			.map((key) => key.toLowerCase());
		return keys.some((key) => COMMIT_KEYS.has(key));
	}
	if (tool === "type_text" || tool === "set_value") {
		const text = typeof args.text === "string" ? args.text : typeof args.value === "string" ? args.value : "";
		return /[\r\n]/.test(text);
	}
	if (tool === "run_steps" && Array.isArray(args.steps)) {
		return args.steps.some((raw) => {
			if (!raw || typeof raw !== "object") return false;
			const step = raw as Record<string, unknown>;
			if (typeof step.tool === "string") return commitsSomething(step.tool, (step.args as Record<string, unknown>) ?? {});
			return Object.entries(step).some(([name, value]) =>
				value && typeof value === "object" && commitsSomething(name, value as Record<string, unknown>));
		});
	}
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
	if (tool === "run_steps" && Array.isArray(args.steps)) {
		for (const raw of args.steps) {
			if (!raw || typeof raw !== "object") continue;
			const step = raw as Record<string, unknown>;
			if (typeof step.tool === "string") collect(step.tool, (step.args as Record<string, unknown>) ?? {});
			for (const [name, value] of Object.entries(step)) if (value && typeof value === "object") collect(name, value as Record<string, unknown>);
		}
	}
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

function describeStep(tool: string, args: Record<string, unknown>): string {
	switch (tool) {
		case "type_text": return `Type ${JSON.stringify(String(args.text ?? "").slice(0, 80))}`;
		case "press_key": return `Press ${String(args.key ?? "a key")}`;
		case "click": return "Click";
		case "launch_app": return `Open ${namedApp(args) ?? "an app"}`;
		case "bring_to_front": return "Bring a window to the front";
		case "get_window_state": return "Look at a window";
		case "list_windows": return "List open windows";
		case "run_steps": return `Take ${Array.isArray(args.steps) ? args.steps.length : "several"} actions`;
		default: return tool;
	}
}

export function startCloudLend(deps: CloudLendDeps) {
	const now = () => deps.now?.() ?? Date.now();
	const newId = () => deps.newId?.() ?? crypto.randomUUID();
	const grants = new Map<string, LendGrant>();
	const strikes = new Map<string, number>();
	const seen: string[] = [];
	const running = new Map<string, Running>();
	const sessions = new Map<string, SessionRef>();
	// One card at a time per session: a second step waits for the first answer.
	const asking = new Map<string, Promise<unknown>>();
	let socket: LendSocket | undefined;
	let connected = false;
	let stopped = false;
	let generation = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let backoff = 1_000;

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

	const sessionGrant = (sessionId: string) =>
		[...grants.values()].find((grant) => grant.sessionId === sessionId && live(grant));

	const abortSession = (sessionId: string | undefined, refusal: LendRefusal) => {
		for (const run of running.values()) {
			if (!sessionId || run.sessionId === sessionId) run.controller.abort(refusal);
		}
	};

	const stopAll = (message: string) => {
		const refusal = new LendRefusal("failed", "LOCAL_STOPPED", message);
		abortSession(undefined, refusal);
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

	/** The app a step acts in, resolved on this computer, never taken from AO Cloud. */
	const appOf = async (call: Call, args: Record<string, unknown>, signal: AbortSignal): Promise<string | undefined> => {
		if (call.tool === "launch_app") return namedApp(args);
		const pid = args.pid;
		if (pid === undefined) return undefined;
		const listed = await deps.computerUse("call", "cloud", { tool: "list_windows", arguments: {}, sessionId: `cloud-${call.session.id}` }, signal);
		const window = windowsOf(listed).find((item) => String(item.pid) === String(pid));
		return window ? windowApp(window) : undefined;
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

	/** Finds or asks for the grant this step runs under, and checks it covers the step. */
	const admit = async (call: Call, args: Record<string, unknown>, app: string | undefined, signal: AbortSignal): Promise<LendGrant> => {
		const step = describeStep(call.tool, args);
		let grant = sessionGrant(call.session.id);
		if (!grant) {
			if (!app && call.tool !== "list_windows") {
				throw new LendRefusal("denied", "LOCAL_OUT_OF_SCOPE", "Name the window's app (pid) or open one with launch_app first, so the person can allow that app.");
			}
			const choice = await waitForPerson(call, signal, () => deps.ask({
				kind: "grant", session: call.session, task: call.task ?? "", why: call.why, step,
				app: app ?? "", sensitive: !!app && isSensitiveApp(app),
			}, signal));
			if (choice === "deny") throw new LendRefusal("denied", "LOCAL_GRANT_DENIED", "The person didn't allow this step on their computer.");
			grant = {
				grantId: newId(), sessionId: call.session.id, capability: "screen", state: "active",
				scope: { apps: app ? [app] : [] }, endsWithTurn: true,
				stepBudget: choice === "once" ? 1 : STEP_BUDGET, stepsUsed: 0, task: call.task ?? "",
				...(choice === "once" ? { once: true } : {}),
				...(choice === "minutes" ? { expiresAt: new Date(now() + GRANT_MINUTES * 60_000).toISOString() } : {}),
			};
			grants.set(grant.grantId, grant);
			reportGrant(grant);
		} else if (app && !appMatches(grant.scope.apps, app)) {
			if (grant.once) outOfScope(grant, `This step is in ${app}, outside what the person allowed.`);
			const allowed = await waitForPerson(call, signal, () => deps.confirm({
				kind: "add-app", session: call.session, why: call.why, step, app, sensitive: isSensitiveApp(app),
			}, signal));
			if (!allowed) outOfScope(grant, `The person didn't allow ${app} for this session.`);
			if (!live(grant)) throw new LendRefusal("failed", "LOCAL_STOPPED", "The grant ended while the person was asked.");
			grant.scope.apps.push(app);
			reportGrant(grant);
		}
		if (grant.stepsUsed >= grant.stepBudget) {
			const more = !grant.once && await waitForPerson(call, signal, () => deps.confirm({ kind: "budget", session: call.session, used: grant.stepsUsed }, signal));
			if (!more) {
				endGrant(grant);
				throw new LendRefusal("denied", "LOCAL_BUDGET_EXHAUSTED", `This session used its ${grant.stepBudget} steps on the person's computer.`);
			}
			grant.stepBudget += STEP_BUDGET;
		}
		const reason: ConfirmReason | undefined = commitsSomething(call.tool, args) ? "submit" : looksLikeBlob(call.tool, args) ? "blob" : undefined;
		if (reason) {
			const allowed = await waitForPerson(call, signal, () => deps.confirm({ kind: "confirm", session: call.session, why: call.why, step, app: app ?? "", reason }, signal));
			if (!allowed) throw new LendRefusal("denied", "LOCAL_CONFIRMATION_DENIED", "The person didn't confirm this step.");
		}
		return grant;
	};

	const toResult = (call: Call, app: string | undefined, raw: unknown) => {
		const answer = (raw ?? {}) as { result?: unknown; images?: { mimeType?: string; data?: string }[]; stepError?: string };
		const images = (answer.images ?? [])
			.filter((image) => typeof image.data === "string" && image.data.length <= MAX_IMAGE_BASE64)
			.map((image) => ({ mediaType: image.mimeType === "image/jpeg" ? "image/jpeg" : "image/png", data: image.data as string }));
		let result: unknown = answer.stepError ? { result: answer.result, stepError: answer.stepError } : answer.result ?? {};
		if (JSON.stringify(result).length > MAX_RESULT_BYTES) result = { truncated: true, message: "The step's output was over 1 MiB." };
		return { callId: call.callId, status: "ok", ranOn: { deviceId: "", name: deps.name(), ...(app ? { app } : {}) }, result, images };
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
				if (!app) return [];
				if (appMatches(grant.scope.apps, app)) return [window];
				return [{ pid: window.pid, window_id: window.window_id, app_name: app }];
			}) },
		};
	};

	const runCall = async (call: Call) => {
		const controller = new AbortController();
		running.set(call.callId, { controller, sessionId: call.session.id });
		sessions.set(call.session.id, call.session);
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
			if (call.capability !== "screen") throw new LendRefusal("failed", "LOCAL_ROW_OFF", `${deps.name()} lends only its screen.`);
			if (!deps.rows().screen) throw new LendRefusal("failed", "LOCAL_ROW_OFF", `${deps.name()} isn't lending its screen to Cloud sessions.`);
			if (call.tool === "tools") {
				const tools = await Promise.race([deps.computerUse("tools", "cloud", undefined, signal), aborted]);
				return { callId: call.callId, status: "ok", ranOn: { deviceId: "", name: deps.name() }, result: { tools } };
			}
			app = await Promise.race([appOf(call, args, signal), aborted]);
			if (args.pid !== undefined && !app) {
				throw new LendRefusal("denied", "LOCAL_OUT_OF_SCOPE", "No open window has that pid; list the windows again.");
			}
			const grant = await Promise.race([oneAtATime(call.session.id, () => admit(call, args, app, signal)), aborted]);
			grant.stepsUsed += 1;
			if (grant.once) grant.state = "ended";
			reportGrant(grant);
			const raw = await Promise.race([
				deps.computerUse("call", "cloud", { tool: call.tool, arguments: args, sessionId: `cloud-${call.session.id}` }, signal),
				aborted,
			]);
			return toResult(call, app, call.tool === "list_windows" ? filterWindows(raw, grant) : raw);
		} catch (error) {
			const refusal = error instanceof LendRefusal
				? error
				: new LendRefusal("failed", (error as { code?: string })?.code || "LOCAL_STEP_FAILED", (error as Error)?.message || "The step failed.");
			return {
				callId: call.callId, status: refusal.status,
				ranOn: { deviceId: "", name: deps.name(), ...(app ? { app } : {}) },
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
				if (typeof call.callId !== "string" || !call.session?.id || seen.includes(call.callId)) return;
				seen.push(call.callId);
				if (seen.length > MAX_SEEN_CALLS) seen.shift();
				void runCall(call).then((result) => send({ type: "result", result }));
				return;
			}
			case "cancel": {
				const run = running.get(String(message.callId));
				run?.controller.abort(new LendRefusal("failed", "LOCAL_STOPPED", "AO Cloud cancelled the step."));
				return;
			}
			case "turn-ended": {
				const sessionId = String(message.sessionId ?? "");
				for (const grant of [...grants.values()]) {
					if (grant.sessionId === sessionId && grant.endsWithTurn) endGrant(grant);
				}
				return;
			}
			case "hello-rejected":
				deps.log?.("[cloud-lend] AO Cloud rejected the hello", message.error);
				return;
		}
	};

	const scheduleReconnect = () => {
		if (stopped || retry) return;
		retry = setTimeout(() => {
			retry = undefined;
			void connect();
		}, backoff);
		backoff = Math.min(backoff * 2, 30_000);
	};

	const connect = async () => {
		const mine = ++generation;
		if (stopped || !deps.rows().screen) return;
		const [base, device] = await Promise.all([deps.controlPlane(), deps.device()]);
		if (mine !== generation || stopped || !deps.rows().screen) return;
		if (!base || !device) return;
		const url = new URL("/api/cloud/v1/me/lend", base);
		url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
		const opened = deps.connect(url.toString(), { authorization: `Bearer ${device.token}` });
		socket = opened;
		opened.on("open", () => {
			if (socket !== opened) return;
			connected = true;
			deps.state?.("connected");
			send({
				type: "hello", version: PROTOCOL_VERSION, deviceId: device.deviceId, name: deps.name(),
				rows: deps.rows(), grants: [...grants.values()].filter(live),
			});
		});
		opened.on("message", (data) => {
			if (socket !== opened) return;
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
		opened.on("error", (error) => deps.log?.("[cloud-lend] socket error", error));
		opened.on("close", (code) => {
			if (socket !== opened) return;
			socket = undefined;
			connected = false;
			// Steps in flight can't report back; the grants stay, so a
			// reconnect continues them.
			abortSession(undefined, new LendRefusal("failed", "LOCAL_OFFLINE", "The connection to AO Cloud closed."));
			deps.state?.(code === CLOSE_REVOKED || code === CLOSE_REPLACED ? "off" : "unreachable");
			if (code === CLOSE_REVOKED) {
				stopAll("This computer was removed from Cloud lending.");
				deps.revoked();
				return;
			}
			// Another copy of the app took over this computer's socket.
			if (code === CLOSE_REPLACED) return;
			scheduleReconnect();
		});
	};

	void connect();

	return {
		/** Rows or sign-in changed: reconnect, or stop lending. */
		update() {
			if (!deps.rows().screen) {
				stopAll(`${deps.name()} stopped lending its screen.`);
				generation++;
				socket?.close(1000, "rows off");
				socket = undefined;
				connected = false;
				deps.state?.("off");
				return;
			}
			if (socket && connected) {
				send({ type: "rows", rows: deps.rows() });
				return;
			}
			if (!socket) void connect();
		},
		/** The menu-bar Stop: ends every grant and fails the steps in flight. */
		stopUse() {
			stopAll("The person stopped this session using their computer.");
		},
		grants: () => [...grants.values()],
		dispose() {
			stopped = true;
			if (retry) clearTimeout(retry);
			stopAll(`${deps.name()} stopped lending its screen.`);
			socket?.close(1000, "quit");
			socket = undefined;
		},
	};
}
