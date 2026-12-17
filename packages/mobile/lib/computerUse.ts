import type { ComputerUseEntry } from "./api";

function actionLabel({ tool, arguments: args }: ComputerUseEntry): string {
	const app = typeof args?.app === "string" ? args.app : "";
	switch (tool) {
		case "get_window_state": return "Inspect window";
		case "get_desktop_state": return "Inspect desktop";
		case "list_windows": return app ? `List ${app} windows` : "List windows";
		case "launch_app": {
			const name = typeof args?.name === "string" ? args.name.split("/").pop()?.replace(/\.app$/i, "") : undefined;
			return `Open ${name || args?.bundle_id || "app"}`;
		}
		case "bring_to_front": return "Bring app to front";
		case "click": return args?.button === "right" ? "Right-click" : args?.count === 2 ? "Double-click" : "Click";
		case "type_text": return "Type text";
		case "press_key": return args?.key ? `Press ${args.key}` : "Press key";
		case "run_steps": {
			const count = Array.isArray(args?.steps) ? args.steps.length : 0;
			return `Run ${count ? count + " " : ""}${count === 1 ? "action" : "actions"}${app ? " in " + app : ""}`;
		}
		default: return tool.charAt(0).toUpperCase() + tool.slice(1).replace(/_/g, " ");
	}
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
