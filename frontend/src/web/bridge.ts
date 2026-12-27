import { coerceUiSettings, DEFAULT_UI_SETTINGS, type UiSettings } from "../shared/ui-locale";
import { matchesAppShortcut, type AppShortcutId, type KeybindingOverrides } from "../shared/shortcuts";
import type { WebBridge } from "../shared/web-bridge";
import { createCloudCpBridge } from "./cloud-cp";
import { gatewayRequest, startSignIn, type GatewaySession } from "./gateway";
import { takePendingShare } from "./links";
import { localDaemonStatus } from "./local-daemon";
import { createRemotesBridge } from "./remotes";

const UI_SETTINGS = "ao.web.uiSettings";
const KEYBINDINGS = "ao.web.keybindings";

function readStored(key: string): unknown {
	try {
		return JSON.parse(localStorage.getItem(key) ?? "null");
	} catch {
		return null;
	}
}

function readKeybindings(): KeybindingOverrides {
	return (readStored(KEYBINDINGS) ?? {}) as KeybindingOverrides;
}

/** The shortcuts the desktop's main process matches itself; every other one the renderer already hears. */
function createShortcuts() {
	const listeners = new Map<AppShortcutId, Set<() => void>>();
	const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);
	let recording = false;
	window.addEventListener("keydown", (event) => {
		if (recording || event.isComposing || event.repeat || event.defaultPrevented) return;
		const chord = { key: event.key, code: event.code, ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey, alt: event.altKey };
		const overrides = readKeybindings();
		const inTerminal = event.target instanceof Element && event.target.closest(".xterm") !== null;
		for (const [id, handlers] of listeners) {
			if (handlers.size === 0 || !matchesAppShortcut(id, chord, isMac, overrides)) continue;
			if (inTerminal && !isMac && chord.ctrl && !chord.shift) continue;
			event.preventDefault();
			event.stopPropagation();
			for (const handler of Array.from(handlers)) handler();
			return;
		}
	}, true);
	return {
		on: (id: AppShortcutId) => (handler: () => void) => {
			const handlers = listeners.get(id) ?? new Set();
			listeners.set(id, handlers.add(handler));
			return () => {
				handlers.delete(handler);
			};
		},
		setRecording: (on: boolean) => {
			recording = on;
		},
	};
}

function createNotifications(): WebBridge["notifications"] {
	const clicks = new Set<(id: string) => void>();
	const sounds = new Set<() => void>();
	return {
		show: async ({ id, title, body, tag, alertWhenFocused }) => {
			if (document.hasFocus() && !alertWhenFocused) return { toasted: false, heldOut: false };
			if (readUiSettings().soundNotificationsEnabled) for (const play of sounds) play();
			if (!("Notification" in window) || Notification.permission !== "granted") return { toasted: false, heldOut: false };
			const notification = new Notification(title, { body, tag: tag ?? id, silent: true });
			notification.onclick = () => {
				window.focus();
				notification.close();
				for (const listener of clicks) listener(id);
			};
			return { toasted: true, heldOut: false };
		},
		setBadge: async (count) => {
			document.title = count > 0 ? `(${count}) Orchestrator` : "Orchestrator";
		},
		onClick: (listener) => {
			clicks.add(listener);
			return () => {
				clicks.delete(listener);
			};
		},
		onPlaySound: (listener) => {
			sounds.add(listener);
			return () => {
				sounds.delete(listener);
			};
		},
	};
}

/** Browsers show the permission prompt only for a click or key press, so the first one asks. */
function askForNotificationsOnFirstUse(): void {
	if (!("Notification" in window) || Notification.permission !== "default") return;
	window.addEventListener("pointerup", () => void Notification.requestPermission(), { once: true });
}

function readUiSettings(): UiSettings {
	return coerceUiSettings({ ...DEFAULT_UI_SETTINGS, ...(readStored(UI_SETTINGS) as object | null) });
}

export function createWebBridge({ account, controlPlaneUrl }: GatewaySession, sessionEnd: { signedOut: () => void; check: () => Promise<void> }): WebBridge {
	const shortcuts = createShortcuts();
	if (readUiSettings().notificationsEnabled) askForNotificationsOnFirstUse();
	return {
		app: {
			onNewSessionShortcut: shortcuts.on("new-session"),
			onKeyboardShortcutsHelp: shortcuts.on("keyboard-shortcuts"),
			onNewShellTerminalShortcut: shortcuts.on("new-shell-terminal"),
			onCloseShellTerminalShortcut: shortcuts.on("close-shell-terminal"),
			onOpenSettingsShortcut: (listener) => shortcuts.on("open-settings")(() => listener()),
			onPreviousSessionShortcut: shortcuts.on("previous-session"),
			onNextSessionShortcut: shortcuts.on("next-session"),
			onPreviousTabShortcut: shortcuts.on("previous-tab"),
			onNextTabShortcut: shortcuts.on("next-tab"),
		},
		daemon: {
			getStatus: async () => localDaemonStatus,
			start: async () => localDaemonStatus,
			restart: async () => localDaemonStatus,
		},
		cloud: {
			getSession: async () => account,
			signIn: async () => startSignIn(),
			signOut: async (only) => {
				if (only !== undefined && only !== account?.user.id) return false;
				const { logoutUrl } = await gatewayRequest<{ logoutUrl: string | null }>("/auth/logout", { method: "POST" });
				sessionEnd.signedOut();
				location.assign(logoutUrl ?? "/");
				return true;
			},
			takePendingShareLink: async () => takePendingShare(),
		},
		cloudCp: createCloudCpBridge(controlPlaneUrl, () => void sessionEnd.check()),
		remotes: createRemotesBridge(),
		notifications: createNotifications(),
		uiSettings: {
			get: async () => readUiSettings(),
			set: async (settings) => {
				const next = coerceUiSettings({ ...readUiSettings(), ...settings });
				if (next.notificationsEnabled && !readUiSettings().notificationsEnabled && "Notification" in window && Notification.permission === "default") {
					void Notification.requestPermission();
				}
				localStorage.setItem(UI_SETTINGS, JSON.stringify(next));
				return next;
			},
		},
		keybindings: {
			get: async () => readKeybindings(),
			set: async (overrides) => {
				localStorage.setItem(KEYBINDINGS, JSON.stringify(overrides));
				return overrides;
			},
			setRecording: async (on) => shortcuts.setRecording(on),
		},
	};
}
