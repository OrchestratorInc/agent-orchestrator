import type { BrowserWindow, IpcMainEvent, WebContents } from "electron";
import type { TrayController } from "./tray";
import { OPEN_SETTINGS_SHORTCUT_CHANNEL } from "../shared/shortcuts";
import { TRAY_OPEN_ORCHESTRATOR_CHANNEL, type TrayAttentionState, type TrayOpenOrchestratorTarget } from "../shared/tray";

export function isTrayEnabled(platform: NodeJS.Platform): boolean {
	return platform === "darwin" || platform === "win32" || platform === "linux";
}

export type TrayLifecycleDeps = {
	getWindow: () => BrowserWindow | null;
	getContents?: () => WebContents | null;
	getTrayController: () => TrayController | null;
	focusWindow: () => void;
};

export type TrayLifecycle = {
	openOrchestrator(target: TrayOpenOrchestratorTarget): void;
	openSettings(): void;
	handleSetAttentionState(event: IpcMainEvent, state: TrayAttentionState): void;
	handleRendererReady(event: IpcMainEvent): void;
	clearPendingTarget(): void;
	clear(): void;
	dispose(): void;
};

type PendingMessage = { channel: string; args: unknown[] };

export function createTrayLifecycle(deps: TrayLifecycleDeps): TrayLifecycle {
	let pending: PendingMessage | null = null;

	function getContents(): WebContents | null {
		return deps.getContents?.() ?? deps.getWindow()?.webContents ?? null;
	}

	function isFromMainWindow(event: IpcMainEvent): boolean {
		const contents = getContents();
		return contents !== null && event.sender === contents;
	}

	function clearPendingTarget(): void {
		pending = null;
	}

	function deliver(channel: string, ...args: unknown[]): void {
		const contents = getContents();
		deps.focusWindow();
		if (contents && !contents.isLoadingMainFrame()) {
			contents.send(channel, ...args);
			return;
		}
		pending = { channel, args };
	}

	return {
		openOrchestrator(target) {
			deliver(TRAY_OPEN_ORCHESTRATOR_CHANNEL, target);
		},
		openSettings() {
			deliver(OPEN_SETTINGS_SHORTCUT_CHANNEL);
		},
		handleSetAttentionState(event, state) {
			const tray = deps.getTrayController();
			if (!tray || !isFromMainWindow(event)) return;
			tray.setState(state);
		},
		handleRendererReady(event) {
			if (!isFromMainWindow(event)) return;
			const message = pending;
			pending = null;
			if (message) getContents()?.send(message.channel, ...message.args);
		},
		clear() {
			clearPendingTarget();
			deps.getTrayController()?.clear();
		},
		clearPendingTarget,
		dispose() {
			deps.getTrayController()?.dispose();
		},
	};
}
