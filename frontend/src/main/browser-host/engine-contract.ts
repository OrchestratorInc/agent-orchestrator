// Public TypeScript contract for the optional browser automation engine
// (`@orchestratorinc/browser-engine`). Keep this file pure types/interfaces with
// zero runtime code and zero private package imports so OSS builds typecheck
// and run cleanly against `engine-stub.ts`. It only declares what the host
// uses; the engine's own types are a superset.

type MaybePromise<T> = T | Promise<T>;

export type AgentBrowserDebugger = {
	attach(protocolVersion?: string): void;
	detach(): void;
	isAttached(): boolean;
	sendCommand(
		method: string,
		commandParams?: Record<string, unknown>,
		sessionId?: string,
	): Promise<unknown>;
	on(event: "message" | "detach", listener: (...args: unknown[]) => void): unknown;
	off?(event: "message" | "detach", listener: (...args: unknown[]) => void): unknown;
};

export type AgentBrowserTarget = {
	id: string;
	url: string;
	title: string;
	viewportSize?: { width: number; height: number } | null;
	debugger: AgentBrowserDebugger;
};

export type OpenBrowserTab = {
	targetId: string;
	url: string;
	title: string;
	active: boolean;
	attached: boolean;
	ownership?: "owned" | "borrowed";
	faviconUrl?: string;
};

export type AgentBrowserTargetProvider = {
	listTargets(): AgentBrowserTarget[];
	/** The host's own `runSignal` (browser_run): return once the page arrives, or throw if none does. */
	createTarget(url: string, runSignal?: AbortSignal): Promise<AgentBrowserTarget>;
	/** Concurrent REPL opens leave selection to activateTarget. */
	createBackgroundTarget?(url: string, signal?: AbortSignal): Promise<AgentBrowserTarget>;
	/** Temporarily paint a parked target without changing selection or focus. */
	withScreenshotTarget?<T>(
		targetId: string, expectedDebugger: AgentBrowserDebugger, signal: AbortSignal, capture: () => Promise<T>,
	): Promise<T>;
	activateTarget(targetId: string): MaybePromise<void>;
	closeTarget(targetId: string): MaybePromise<"closed" | "outside-agent-tabs" | void>;
	listOpenTabs?(): MaybePromise<OpenBrowserTab[]>;
	attachTab?(targetId: string): MaybePromise<AgentBrowserTarget | void>;
	attachActiveTab?(): MaybePromise<AgentBrowserTarget | null | undefined>;
	detachTarget?(targetId: string): MaybePromise<void>;
	getTabOwnership?(targetId: string): "owned" | "borrowed" | undefined;
};

export type BrowserAutomationResult = Record<string, unknown>;

export type BrowserAutomationScreenshotResult = {
	data: string;
	width: number;
	height: number;
	annotations?: unknown[];
	annotationsUnavailable?: true;
	_boundary?: Record<string, string>;
	untrustedExternalContent: true;
};

export interface BrowserAutomationRuntime {
	getFrameManager?(): PanelFrameManager;
	prepare(): Promise<void>;
	runAction(
		sessionId: string,
		action: string,
		args: Record<string, unknown>,
		provider?: AgentBrowserTargetProvider,
		signal?: AbortSignal,
	): Promise<BrowserAutomationResult>;
	screenshot(
		sessionId: string,
		provider: AgentBrowserTargetProvider,
		signal?: AbortSignal,
		options?: { annotate?: boolean },
	): Promise<BrowserAutomationScreenshotResult>;
	reconcileTargets(sessionId: string): void;
	closeSession(sessionId: string): Promise<void>;
	dispose(): Promise<void>;
}

export type Rect = { x: number; y: number; width: number; height: number };

export type Annotation = { ref: string; role?: string; name?: string; rect: Rect };

export type AnnotatePngFn = (
	pngBase64: string,
	items: readonly Annotation[],
	viewport: { width: number; height: number },
) => MaybePromise<string>;

/** The slice of the engine's frame manager the host reads. */
export interface PanelFrameManager {
	registerPressGuard?(debuggerSession: AgentBrowserDebugger, signal?: AbortSignal): Promise<string>;
	getPendingDialog(targetId: string): { type: string; message: string } | undefined;
}

export type PanelBrowserRuntimeOptions = {
	log?: (message: string) => void;
	annotatePng?: AnnotatePngFn;
};

export interface PanelBrowserRuntime extends BrowserAutomationRuntime {
	getFrameManager(): PanelFrameManager;
	getActiveTargetId(sessionId: string): string | undefined;
	setActiveTargetId(sessionId: string, targetId: string): void;
}

/** How much a session asks before acting (the engine classifies each action). */
export type ApprovalMode = "off" | "risky" | "every-submit";

/** A remembered per-site approval: `category` is always allowed on `site`. */
export type ApprovalSiteRule = { site: string; category: string };

/** An action the engine classified as needing the user. */
export type ApprovalPromptRequest = {
	sessionId: string;
	site: string;
	url: string;
	pageTitle?: string;
	action: string;
	category: string;
	reason: string;
	element?: string;
	image?: string;
	signal?: AbortSignal;
};

export type ApprovalDecision = boolean | { approved: boolean; reason?: string; timedOut?: boolean };

export type ReplOutputEntry = { level: "log" | "warn" | "error"; text: string };

export type ReplImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export type ReplOutputImage = {
	mimeType: ReplImageMimeType;
	data: string;
	width?: number;
	height?: number;
	note?: string;
};

export type ReplRunOptions = {
	/** Validated by the engine: a finite number in `[1, maxTimeoutMs]`. */
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Artifact directory for this run and later ones; the engine confines file I/O to it. */
	artifactDir?: string;
	/** Approval mode and site rules for this run only (engine default mode: `"risky"`). */
	approvalMode?: ApprovalMode;
	siteRules?: readonly ApprovalSiteRule[];
};

export type ReplRunResult = {
	ok: boolean;
	output: string;
	logs: ReplOutputEntry[];
	images?: ReplOutputImage[];
	truncated: boolean;
	error?: { name: string; code: string; message: string; stack?: string; category?: string };
	durationMs: number;
};

/** A decoded image the engine downscales for `display()` output. */
export type ReplDecodedImage = {
	readonly width: number;
	readonly height: number;
	resize(width: number, height: number): MaybePromise<ReplDecodedImage>;
	toPng(): MaybePromise<Uint8Array>;
	toJpeg(quality: number): MaybePromise<Uint8Array>;
};

/** Host image codec; `decode` returns `null` for bytes it cannot read. */
export type ReplImageResizer = {
	decode(bytes: Uint8Array, mimeType: ReplImageMimeType): MaybePromise<ReplDecodedImage | null | undefined>;
};

export type SecretGuardTarget = { sessionId: string; targetId: string; url: string };

type BlockReason = string | null | undefined | false;

/**
 * Host adapter for secrets the host filled into pages. The engine decides which
 * actions need which check and throws the secret error codes.
 */
export type SecretGuard = {
	hasFilledSecret(target: SecretGuardTarget): MaybePromise<boolean>;
	selectorProbeBlocked(target: SecretGuardTarget, selector: string): MaybePromise<BlockReason>;
	screenshotBlocked(target: SecretGuardTarget): MaybePromise<BlockReason>;
	keyPressBlocked(target: SecretGuardTarget): MaybePromise<BlockReason>;
	scrubResult?(
		result: ReplRunResult,
		context: { sessionId: string; targetId?: string; url?: string },
	): MaybePromise<ReplRunResult>;
};

export type PageEventName = "close" | "crash" | "popup";

export type BrowserReplSessionOptions = {
	sessionId: string;
	runtime: PanelBrowserRuntime;
	frameManager?: PanelFrameManager;
	targetProvider: AgentBrowserTargetProvider;
	/** Called only for actions the engine decided need the user. */
	approvalPrompt?: (request: ApprovalPromptRequest) => MaybePromise<ApprovalDecision>;
	secretGuard?: SecretGuard;
	imageResizer?: ReplImageResizer;
	maxImages?: number;
	maxImageBytes?: number;
	maxTotalImageBytes?: number;
	onViewportOverrideChange?: (
		targetId: string,
		size: { width: number; height: number } | null,
	) => MaybePromise<void>;
	onAfterNavigate?: (targetId: string) => MaybePromise<void>;
	defaultTimeoutMs?: number;
	maxTimeoutMs?: number;
};

export interface ReplSandbox {
	readonly sessionId: string;
	readonly disposed: boolean;
	emitPageEvent(targetId: string, event: PageEventName, payload?: unknown): void;
	run(code: string, options?: ReplRunOptions): Promise<ReplRunResult>;
	reset(options?: { signal?: AbortSignal }): Promise<void>;
	dispose(): Promise<void>;
}

/** FIFO task queue the engine exports; a task canceled while queued rejects with `BROWSER_COMMAND_CANCELED`. */
export interface SerialTaskQueueContract {
	run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}
