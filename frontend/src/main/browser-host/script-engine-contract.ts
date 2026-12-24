// What Orchestrator's desktop app and this engine agree on. The app keeps an
// exact copy of this file, so it holds types only and imports nothing.

type MaybePromise<T> = T | Promise<T>;

/** Electron's `webContents.debugger`, or anything else that speaks the DevTools protocol to one page. */
export type PageDebugger = {
	attach(protocolVersion?: string): void;
	detach(): void;
	isAttached(): boolean;
	sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
	on(event: "message" | "detach", listener: (...args: unknown[]) => void): unknown;
	off?(event: "message" | "detach", listener: (...args: unknown[]) => void): unknown;
};

/** A tab the script may drive. */
export type ScriptTab = { id: string; url: string; title: string; debugger: PageDebugger };

/** `owned`: a script opened it, so a script may close it. `borrowed`: the person's; closing it only lets go of it. */
export type TabOwnership = "owned" | "borrowed";

export type OpenTab = {
	targetId: string;
	url: string;
	title: string;
	/** The tab the person has in front. */
	active: boolean;
	attached: boolean;
	ownership?: TabOwnership;
};

/** The host's tabs. Every id is the host's own tab id. */
export type ScriptTabs = {
	listTargets(): ScriptTab[];
	listOpenTabs(): OpenTab[];
	/** Opens a tab for the script, and returns once its page can be used. */
	createTarget(url: string): Promise<ScriptTab>;
	/** The script turned to this tab: get it ready for input and drawing. */
	activateTarget(targetId: string): MaybePromise<void>;
	closeTarget(targetId: string): MaybePromise<"closed" | "outside-agent-tabs">;
	getTabOwnership(targetId: string): TabOwnership | undefined;
};

type SecretQuery = { sessionId: string; targetId: string; url: string };
type Refusal = string | null | undefined | false;

/** Keeps passwords the host typed into a page away from the script. Each answer is a reason to refuse. */
export type SecretGuard = {
	hasFilledSecret(query: SecretQuery): MaybePromise<boolean>;
	selectorProbeBlocked(query: SecretQuery, selector: string): MaybePromise<Refusal>;
	screenshotBlocked(query: SecretQuery): MaybePromise<Refusal>;
	keyPressBlocked(query: SecretQuery): MaybePromise<Refusal>;
	/** Masks filled secrets in what was read from the tab, before the script gets it. */
	scrub<T>(query: SecretQuery, value: T): MaybePromise<T>;
};

export type CookieAccessRequest = {
	sessionId: string;
	targetId: string;
	/** The host name whose cookies the script wants to read, such as `github.com`. */
	site: string;
	/** `values`: cookie values. `login`: cookies and local storage, to save a signed-in state. */
	kind: "values" | "login";
	signal: AbortSignal;
};

export type CookieAccessDecision = { allowed: boolean; reason?: string };

export type DecodedImage = {
	readonly width: number;
	readonly height: number;
	resize(width: number, height: number): MaybePromise<DecodedImage>;
	toPng(): MaybePromise<Uint8Array>;
	toJpeg(quality: number): MaybePromise<Uint8Array>;
};

export type ScriptSessionOptions = {
	sessionId: string;
	tabs: ScriptTabs;
	secretGuard?: SecretGuard;
	/** Asked before a script reads cookie values of a site that is not local. Left out: never allowed. */
	cookieAccess?(request: CookieAccessRequest): MaybePromise<CookieAccessDecision>;
	/** Shrinks images before they are returned. `decode` gives `null` for bytes it cannot read. */
	imageCodec?: { decode(bytes: Uint8Array): MaybePromise<DecodedImage | null> };
	/** The page changed under the script, so its renderer may be a new one. */
	onAfterNavigate?(targetId: string): MaybePromise<void>;
	/** The script set a viewport size of its own, or gave it back with `null`. */
	onViewportOverrideChange?(targetId: string, size: { width: number; height: number } | null): MaybePromise<void>;
	/** Longest time one run may ask for. */
	maxTimeoutMs?: number;
	/** Most image bytes one run may return. */
	maxTotalImageBytes?: number;
};

export type ScriptRunOptions = {
	/** The tab `page` starts as. */
	tabId?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** The only folder the script may read files from and write them to. */
	artifactDir?: string;
	/** Start with no variables left from earlier runs. */
	reset?: boolean;
};

export type ScriptImage = { mimeType: string; data: string; width?: number; height?: number; note?: string };

export type ScriptResult = {
	ok: boolean;
	/** Everything the script printed, in order. */
	output: string;
	truncated: boolean;
	images?: ScriptImage[];
	error?: { name: string; code: string; message: string; stack?: string };
	durationMs: number;
	/** The tab `page` was when the script ended. */
	tabId?: string;
};

export interface ScriptSession {
	/** Runs one script. Variables stay for the next one. Runs of a session wait for each other. */
	run(code: string, options?: ScriptRunOptions): Promise<ScriptResult>;
	/** Tells the script what happened to a tab: `page.on("close" | "crash" | "popup")`. */
	pageEvent(targetId: string, event: "close" | "crash" | "popup", payload?: { targetId: string; url: string; title: string }): void;
	dispose(): Promise<void>;
}

export interface ScriptEngine {
	readonly version: string;
	/** The tool description that tells a model how to write scripts. Under 2,048 characters, which some agents cut at. */
	readonly guide: string;
	openSession(options: ScriptSessionOptions): ScriptSession;
	dispose(): Promise<void>;
}

export type ScriptEngineModule = {
	createScriptEngine(options?: { log?(message: string): void }): ScriptEngine;
};
