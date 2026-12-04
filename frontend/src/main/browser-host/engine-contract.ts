// Public TypeScript contract for the optional browser automation engine
// (`@orchestratorinc/browser-engine`). Keep this file pure types/interfaces with
// zero runtime code and zero private package imports so OSS builds typecheck
// and run cleanly against `engine-stub.ts`.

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

export type TabOwnership = "owned" | "borrowed";

export type OpenBrowserTab = {
	targetId: string;
	url: string;
	title: string;
	active: boolean;
	attached: boolean;
	ownership?: TabOwnership;
	windowId?: number;
	focusedWindow?: boolean;
	faviconUrl?: string;
};

export type CloseTargetResult = "closed" | "outside-agent-tabs" | void;

export type AgentBrowserTargetProvider = {
	listTargets(): AgentBrowserTarget[];
	createTarget(url: string): Promise<AgentBrowserTarget>;
	activateTarget(targetId: string): Promise<void> | void;
	closeTarget(targetId: string): Promise<CloseTargetResult> | CloseTargetResult;
	listOpenTabs?(): Promise<OpenBrowserTab[]> | OpenBrowserTab[];
	attachTab?(targetId: string): Promise<AgentBrowserTarget | void> | AgentBrowserTarget | void;
	attachActiveTab?():
		| Promise<AgentBrowserTarget | null | undefined>
		| AgentBrowserTarget
		| null
		| undefined;
	detachTarget?(targetId: string): Promise<void> | void;
	getTabOwnership?(targetId: string): TabOwnership | undefined;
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

export type Rect = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type Annotation = {
	ref: string;
	role?: string;
	name?: string;
	rect: Rect;
};

export type AnnotatePngFn = (
	pngBase64: string,
	items: readonly Annotation[],
	viewport: { width: number; height: number },
) => Promise<string> | string;

export type TrackedFrame = {
	frameId: string;
	parentId?: string;
	name: string;
	url: string;
	worldContextId?: number;
};

export type PendingDialog = {
	type: string;
	message: string;
	url: string;
	defaultPrompt?: string;
};

export interface PanelFrameManager {
	getSelectedFrameId(targetId: string): string | undefined;
	getMainFrameId(targetId: string): string | undefined;
	getFrames(targetId: string): TrackedFrame[];
	getFrame(targetId: string, frameId: string): TrackedFrame | undefined;
	getPendingDialog(targetId: string): PendingDialog | undefined;
	clearPendingDialog(targetId: string): void;
	setSelectedFrame(targetId: string, frameId: string | undefined): void;
}

export type PanelBrowserRuntimeOptions = {
	log?: (message: string) => void;
	annotatePng?: AnnotatePngFn;
	frameManager?: PanelFrameManager;
};

export interface PanelBrowserRuntime extends BrowserAutomationRuntime {
	getFrameManager(): PanelFrameManager;
	getActiveTargetId(sessionId: string): string | undefined;
	setActiveTargetId(sessionId: string, targetId: string): void;
	clearActiveTargetId(sessionId: string): void;
	releaseTarget(sessionId: string, targetId: string): void;
}

export type ApprovalCategory = "dom" | "dialog" | "script";

export type ApprovalElementFacts = {
	role?: string;
	name?: string;
	tag?: string;
	inputType?: string;
	href?: string;
	isSubmit?: boolean;
	formAction?: string;
	formMethod?: string;
	formHasPayment?: boolean;
	formHasPassword?: boolean;
	formHasNewPassword?: boolean;
	submitName?: string;
	rect?: { x: number; y: number; width: number; height: number };
	viewport?: { width: number; height: number };
};

export type ApprovalDialogFacts = {
	kind: string;
	message: string;
};

export type ApprovalRequest = {
	sessionId: string;
	category: ApprovalCategory;
	action: string;
	url: string;
	targetId?: string;
	selector?: string;
	method?: string;
	detail?: string;
	signal?: AbortSignal;
	pageTitle?: string;
	frameChain?: string[];
	elementFacts?: ApprovalElementFacts;
	identified?: boolean;
	partial?: boolean;
	dialog?: ApprovalDialogFacts;
	captureElementCrop?: () => Promise<string | undefined>;
};

export type ApprovalDecision =
	| boolean
	| {
			approved: boolean;
			reason?: string;
			timedOut?: boolean;
	  };

export type ApprovalCheckFn = (
	request: ApprovalRequest,
) => Promise<ApprovalDecision> | ApprovalDecision;

export type DocumentGuardRequest = {
	sessionId: string;
	targetId: string;
	action: string;
	selector?: string;
	attribute?: string;
	url: string;
};

export type DocumentGuardFn = (request: DocumentGuardRequest) => Promise<void> | void;

export type VaultLoginOptions = {
	url?: string;
	origin?: string;
	itemId?: string;
	targetId?: string;
	account?: string;
	username?: string;
	selector?: string;
};

export type VaultFillSecretOptions = {
	selector?: string;
	ref?: string;
	itemId?: string;
	origin?: string;
	field?: string;
	secret?: string;
	name?: string;
	account?: string;
	targetId?: string;
	url?: string;
};

export type VaultBridgeRequest =
	| {
			action: "login";
			sessionId: string;
			targetId?: string;
			url?: string;
			options: VaultLoginOptions;
	  }
	| {
			action: "fillSecret";
			sessionId: string;
			targetId?: string;
			url?: string;
			options: VaultFillSecretOptions;
	  };

export type VaultBridgeFn = (
	request: VaultBridgeRequest,
	signal?: AbortSignal,
) => Promise<unknown> | unknown;

export type FetchFn = typeof globalThis.fetch;

export type ReplLogLevel = "log" | "warn" | "error";

export type ReplOutputEntry = {
	level: ReplLogLevel;
	text: string;
};

export type ReplImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export type ReplOutputImage = {
	mimeType: ReplImageMimeType;
	data: string;
	width?: number;
	height?: number;
	viewportWidth?: number;
	viewportHeight?: number;
	note?: string;
};

export type ReplRunOptions = {
	timeoutMs?: number;
	signal?: AbortSignal;
};

export type ReplRunResult = {
	ok: boolean;
	output: string;
	logs: ReplOutputEntry[];
	images?: ReplOutputImage[];
	truncated: boolean;
	error?: {
		name: string;
		code: string;
		message: string;
		stack?: string;
		category?: string;
	};
	durationMs: number;
	/**
	 * Host API calls the script made, keyed by API method name only. The
	 * daemon folds these into usage counts and removes them from the result.
	 */
	stats?: {
		calls: Record<string, number>;
		failedCalls: Record<string, number>;
	};
};

export type PageEventName =
	| "close"
	| "crash"
	| "dialog"
	| "domcontentloaded"
	| "download"
	| "filechooser"
	| "frameattached"
	| "framedetached"
	| "framenavigated"
	| "load"
	| "popup";

export type ViewportSize = {
	width: number;
	height: number;
};

export type TabDescriptor = {
	targetId: string;
	url: string;
	title: string;
	active: boolean;
	ownership?: TabOwnership;
	viewportSize?: ViewportSize | null;
};

export type WorkerSyncState = {
	activeTargetId?: string;
	tabs: TabDescriptor[];
};

export type WorkerBridgeStats = {
	runCount: number;
	resetCount: number;
	memoryUsedBytes?: number;
	[key: string]: unknown;
};

export type WriteOutputFileResult = {
	path: string;
	warning?: string;
};

export type WriteOutputFileFn = (
	rawPath: string,
	bytes: Uint8Array,
	source: string,
) => Promise<WriteOutputFileResult | string | void> | WriteOutputFileResult | string | void;

export type ResolveInputFilePathFn = (rawPath: string) => Promise<string> | string;

export type DownloadBridge = {
	hasDownload?: (guid: string) => boolean;
	waitForPath: (guid: string, signal?: AbortSignal) => Promise<string>;
	saveAs: (
		guid: string,
		rawPath: string,
		signal?: AbortSignal,
	) => Promise<WriteOutputFileResult | string | void>;
	failure: (guid: string, signal?: AbortSignal) => Promise<string | null>;
	cancel: (guid: string) => Promise<void>;
	delete: (guid: string) => Promise<void>;
};

export type DeadlineController = {
	pauseDeadline(): () => void;
	resumeDeadline(): void;
};

export type PlaywrightHostApiOptions = {
	sessionId: string;
	runtime: PanelBrowserRuntime;
	frameManager?: PanelFrameManager;
	targetProvider: AgentBrowserTargetProvider;
	approvalCheck?: ApprovalCheckFn;
	vaultBridge?: VaultBridgeFn;
	documentGuard?: DocumentGuardFn;
	writeOutputFile?: WriteOutputFileFn;
	resolveInputFilePath?: ResolveInputFilePathFn;
	downloadBridge?: DownloadBridge;
	onPageEvent?: (targetId: string, event: PageEventName, payload?: unknown) => void;
	onEventSubscriptionChange?: (targetId: string, event: PageEventName, count: number) => void;
	fetchImpl?: FetchFn;
	deadline?: DeadlineController;
	onViewportOverrideChange?: (
		targetId: string,
		size: ViewportSize | null,
	) => void | Promise<void>;
	onAfterNavigate?: (targetId: string) => void | Promise<void>;
};

export interface PlaywrightHostApi {
	resetSnapshots(): void;
	hasEventListeners(targetId: string, event: PageEventName): boolean;
	notifyPageEvent(targetId: string, event: PageEventName, payload?: unknown): void;
	clearEventSubscriptions(): Promise<void>;
	clearViewportOverrides(): Promise<void>;
	detachBorrowedTabs(options?: { clearDetached?: boolean }): Promise<void>;
	dispose(): void;
	getSyncState(): WorkerSyncState;
	handleRpc(
		method: string,
		params: Record<string, unknown>,
		context: {
			signal: AbortSignal;
			activeTargetId?: string;
		},
	): Promise<{
		value: unknown;
		syncState: WorkerSyncState;
		notices?: ReplOutputEntry[];
	}>;
}

export type BrowserReplSessionOptions = {
	sessionId: string;
	runtime: PanelBrowserRuntime;
	frameManager?: PanelFrameManager;
	targetProvider: AgentBrowserTargetProvider;
	approvalCheck?: ApprovalCheckFn;
	vaultBridge?: VaultBridgeFn;
	documentGuard?: DocumentGuardFn;
	writeOutputFile?: WriteOutputFileFn;
	resolveInputFilePath?: ResolveInputFilePathFn;
	downloadBridge?: DownloadBridge;
	onEventSubscriptionChange?: (targetId: string, event: PageEventName, count: number) => void;
	fetchImpl?: FetchFn;
	onViewportOverrideChange?: (
		targetId: string,
		size: ViewportSize | null,
	) => void | Promise<void>;
	onAfterNavigate?: (targetId: string) => void | Promise<void>;
	workerUrl?: string | URL;
	memoryLimitBytes?: number;
	maxStackSizeBytes?: number;
	defaultTimeoutMs?: number;
	maxTimeoutMs?: number;
	maxOutputBytes?: number;
	maxImages?: number;
	maxImageBytes?: number;
	maxTotalImageBytes?: number;
	interruptGraceMs?: number;
};

export interface ReplSandbox extends DeadlineController {
	readonly sessionId: string;
	readonly disposed: boolean;
	emitPageEvent(targetId: string, event: PageEventName, payload?: unknown): void;
	hasEventListeners(targetId: string, event: PageEventName): boolean;
	run(code: string, options?: ReplRunOptions): Promise<ReplRunResult>;
	reset(): Promise<void>;
	getStats(): Promise<WorkerBridgeStats>;
	dispose(): Promise<void>;
}
