// OSS fallback stub aliased to `@ao/browser-engine-optional*` when the optional
// `@orchestratorinc/browser-engine` package is not present. Keeps normal panel
// navigation, `agent-browser` CLI, and Chrome mode working without private deps
// while returning typed `BROWSER_ENGINE_UNAVAILABLE` for `browser_run`.

import type {
	AgentBrowserTargetProvider,
	Annotation,
	BrowserAutomationResult,
	BrowserAutomationScreenshotResult,
	BrowserReplSessionOptions,
	PageEventName,
	PanelBrowserRuntime as PanelBrowserRuntimeContract,
	PanelBrowserRuntimeOptions,
	PanelFrameManager,
	PendingDialog,
	ReplRunOptions,
	ReplRunResult,
	ReplSandbox,
	TrackedFrame,
	WorkerBridgeStats,
} from "./engine-contract";
import { browserError } from "./utils";

export type * from "./engine-contract";

export const isBrowserEngineAvailable = false;

export const BROWSER_ENGINE_UNAVAILABLE_CODE = "BROWSER_ENGINE_UNAVAILABLE";

export const BROWSER_ENGINE_UNAVAILABLE_MESSAGE =
	"browser_run requires the optional browser automation engine, which is not available in this OSS build";

export const DEFAULT_MAX_REPL_IMAGES = 4;
export const DEFAULT_MAX_REPL_IMAGE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_REPL_TOTAL_IMAGE_BYTES = 4 * 1024 * 1024;

function engineUnavailableError(detail?: string): Error {
	return browserError(
		BROWSER_ENGINE_UNAVAILABLE_CODE,
		detail ?? BROWSER_ENGINE_UNAVAILABLE_MESSAGE,
	);
}

export function engineError(code: string, message: string): Error {
	return browserError(code, message);
}

export function annotateBgraBitmap(
	_bitmap: Uint8Array,
	_width: number,
	_height: number,
	_items: readonly Annotation[],
	_scaleX = 1,
	_scaleY = 1,
): void {
	throw engineUnavailableError("Screenshot annotation requires the optional browser automation engine");
}

export function base64ToBytes(
	_base64: string,
	_errorFactory?: (code: string, message: string) => Error,
): Uint8Array {
	throw engineUnavailableError("Screenshot decoding requires the optional browser automation engine");
}

export function bytesToBase64(_bytes: Uint8Array): string {
	throw engineUnavailableError("Screenshot encoding requires the optional browser automation engine");
}

const noopFrameManager: PanelFrameManager = {
	getSelectedFrameId: () => undefined,
	getMainFrameId: () => undefined,
	getFrames: (): TrackedFrame[] => [],
	getFrame: () => undefined,
	getPendingDialog: (): PendingDialog | undefined => undefined,
	clearPendingDialog: () => undefined,
	setSelectedFrame: () => undefined,
};

export class PanelBrowserRuntime implements PanelBrowserRuntimeContract {
	static readonly isEngineStub = true;

	constructor(_options?: PanelBrowserRuntimeOptions) {}

	getFrameManager(): PanelFrameManager {
		return noopFrameManager;
	}

	getActiveTargetId(_sessionId: string): string | undefined {
		return undefined;
	}

	setActiveTargetId(_sessionId: string, _targetId: string): void {}

	clearActiveTargetId(_sessionId: string): void {}

	releaseTarget(_sessionId: string, _targetId: string): void {}

	async prepare(): Promise<void> {}

	reconcileTargets(_sessionId: string): void {}

	async closeSession(_sessionId: string): Promise<void> {}

	async dispose(): Promise<void> {}

	async runAction(
		_sessionId: string,
		_action: string,
		_args: Record<string, unknown>,
		_provider?: AgentBrowserTargetProvider,
		_signal?: AbortSignal,
	): Promise<BrowserAutomationResult> {
		throw engineUnavailableError();
	}

	async screenshot(
		_sessionId: string,
		_provider: AgentBrowserTargetProvider,
		_signal?: AbortSignal,
		_options?: { annotate?: boolean },
	): Promise<BrowserAutomationScreenshotResult> {
		throw engineUnavailableError();
	}
}

export class BrowserReplSession implements ReplSandbox {
	static readonly isEngineStub = true;
	readonly sessionId: string;
	#disposed = false;

	constructor(options: BrowserReplSessionOptions) {
		this.sessionId = options.sessionId;
	}

	get disposed(): boolean {
		return this.#disposed;
	}

	pauseDeadline(): () => void {
		return () => undefined;
	}

	resumeDeadline(): void {}

	emitPageEvent(_targetId: string, _event: PageEventName, _payload?: unknown): void {}

	hasEventListeners(_targetId: string, _event: PageEventName): boolean {
		return false;
	}

	async run(_code: string, _options?: ReplRunOptions): Promise<ReplRunResult> {
		throw engineUnavailableError();
	}

	async reset(): Promise<void> {}

	async getStats(): Promise<WorkerBridgeStats> {
		return { runCount: 0, resetCount: 0 };
	}

	async dispose(): Promise<void> {
		this.#disposed = true;
	}
}
