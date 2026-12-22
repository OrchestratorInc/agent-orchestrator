import { computerUseStep } from "../../shared/chat/mcp-tool";
import type { ComputerUseEntry } from "./api";

export function computerUseSteps(entries: ComputerUseEntry[]) {
	return entries.map((entry) => {
		// The daemon keeps no typed text in the log; drop it here too, so a
		// step can never show what the agent typed.
		const { text: _text, ...args } = entry.arguments ?? {};
		const step = computerUseStep(entry.tool, args, !entry.ok, entry.error);
		return {
			id: entry.id,
			// Named as the chat and the desktop's Computer use panel name it.
			label: step.label,
			at: entry.at,
			ranOn: entry.ranOn,
			error: entry.ok ? undefined : step.error ?? "Action failed",
			screenshot: entry.screenshots?.at(-1),
		};
	}).reverse();
}
