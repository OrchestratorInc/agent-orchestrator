// OSS fallback stub aliased to `@ao/browser-engine-optional*` when the optional
// `@orchestratorinc/browser-engine` package is not present. Keeps normal panel
// navigation, `agent-browser` CLI, and Chrome mode working without private deps
// while returning typed `BROWSER_ENGINE_UNAVAILABLE` for `browser_run`.

import type {
	Annotation,
	BrowserAutomationResult,
	BrowserAutomationRuntime,
	BrowserAutomationScreenshotResult,
	BrowserReplSessionOptions,
	PanelBrowserRuntime as PanelBrowserRuntimeContract,
	PanelBrowserRuntimeOptions,
	PanelFrameManager,
	ReplRunResult,
	ReplSandbox,
	SerialTaskQueueContract,
} from "./engine-contract";
import { browserError } from "./utils";

export type * from "./engine-contract";

function engineUnavailableError(
	detail = "browser_run requires the optional browser automation engine, which is not available in this OSS build",
): Error {
	return browserError("BROWSER_ENGINE_UNAVAILABLE", detail);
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

export function validateReplRunTimeoutMs(_value: unknown, _maxTimeoutMs: number): number | undefined {
	throw engineUnavailableError();
}

export class SerialTaskQueue implements SerialTaskQueueContract {
	run<T>(_task: () => Promise<T>, _signal?: AbortSignal): Promise<T> {
		return Promise.reject(engineUnavailableError());
	}
}

const noopFrameManager: PanelFrameManager = { getPendingDialog: () => undefined };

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

	async prepare(): Promise<void> {}

	reconcileTargets(_sessionId: string): void {}

	async closeSession(_sessionId: string): Promise<void> {}

	async dispose(): Promise<void> {}

	async runAction(..._args: Parameters<BrowserAutomationRuntime["runAction"]>): Promise<BrowserAutomationResult> {
		throw engineUnavailableError();
	}

	async screenshot(..._args: Parameters<BrowserAutomationRuntime["screenshot"]>): Promise<BrowserAutomationScreenshotResult> {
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

	emitPageEvent(): void {}

	async run(): Promise<ReplRunResult> {
		throw engineUnavailableError();
	}

	async reset(): Promise<void> {}

	async dispose(): Promise<void> {
		this.#disposed = true;
	}
}
