import type { ComputerUseEntry } from "./api";

function actionLabel({ tool, arguments: args }: ComputerUseEntry): string {
	const app = typeof args?.app === "string" ? args.app : "";
	switch (tool) {
		case "get_window_state": return "Inspect window";
		case "get_desktop_state": return "Inspect desktop";
		case "list_windows": return app ? `List ${app} windows` : "List windows";
		case "launch_app": return `Open ${appName(args) ?? "app"}`;
		case "bring_to_front": return "Bring app to front";
		case "click": return args?.button === "right" ? "Right-click" : args?.count === 2 ? "Double-click" : "Click";
		case "type_text": return "Type text";
		case "press_key": {
			const key = keyLabel(args?.key, args?.modifiers);
			return key ? `Press ${key}` : "Press key";
		}
		case "run_steps": {
			const count = Array.isArray(args?.steps) ? args.steps.length : 0;
			return `Run ${count ? count + " " : ""}${count === 1 ? "action" : "actions"}${app ? " in " + app : ""}`;
		}
		default: return tool.charAt(0).toUpperCase() + tool.slice(1).replace(/_/g, " ");
	}
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** "Calculator" for a path, a name or a bundle id alone (com.apple.calculator). */
function appName(args: ComputerUseEntry["arguments"]): string | undefined {
	const name = text(args?.name)?.replace(/\/+$/, "").split("/").pop()?.replace(/\.app$/i, "");
	if (name) return name;
	const last = text(args?.bundle_id)?.split(".").pop();
	return last ? last.charAt(0).toUpperCase() + last.slice(1) : undefined;
}

// The desktop's shortcut notation (frontend mcp-tool.ts), so ⌘Q reads the same on both.
const MODIFIER_SYMBOLS: Record<string, string> = {
	cmd: "⌘", command: "⌘", shift: "⇧", option: "⌥", alt: "⌥", ctrl: "⌃", control: "⌃", fn: "fn ",
};

const KEY_NAMES: Record<string, string> = {
	return: "Return", enter: "Return", tab: "Tab", escape: "Esc", esc: "Esc", space: "Space",
	delete: "Delete", backspace: "Delete", home: "Home", end: "End", pageup: "Page Up", pagedown: "Page Down",
	up: "↑", down: "↓", left: "←", right: "→",
};

function keyLabel(key: unknown, modifiers: unknown): string | undefined {
	const name = text(key);
	if (!name) return undefined;
	const lower = name.toLowerCase();
	const shown = KEY_NAMES[lower] ?? (name.length === 1 || /^f\d{1,2}$/.test(lower) ? name.toUpperCase() : name);
	const held = Array.isArray(modifiers) ? modifiers.map((mod) => MODIFIER_SYMBOLS[String(mod).toLowerCase()] ?? "").join("") : "";
	return `${held}${shown}`;
}

export function computerUseSteps(entries: ComputerUseEntry[]) {
	return entries.map((entry) => ({
		id: entry.id,
		label: actionLabel(entry),
		at: entry.at,
		ranOn: entry.ranOn,
		error: entry.ok ? undefined : entry.error || "Action failed",
		screenshot: entry.screenshots?.at(-1),
	})).reverse();
}
