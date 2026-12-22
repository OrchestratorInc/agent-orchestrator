// The Projects tab on an Orchestrator V2 machine: its orchestrators as a
// messaging list (face, name, a one-line preview, time, unread), newest first,
// and every other project as it was. Pure, so the rules are unit-tested.
import type { HostedProjectRow } from "../hostedRows";
import type { OrchestratorMode } from "../orchestratorMode";
import { orchestratorState } from "../orchestratorView";
import type { BotCharacter } from "../../../shared/orchestrator/bot-look";
import { orchestratorPresentation } from "./identity";

export type OrchestratorListState = "working" | "needs-you" | "idle" | "off";

export type OrchestratorListRow = {
	row: HostedProjectRow;
	name: string;
	look: string;
	character: BotCharacter;
	preview: string;
	/** When it last moved, for the order and the time; null when it never ran. */
	at: string | null;
	unread: boolean;
	state: OrchestratorListState;
};

const PREVIEW_MAX = 140;

/** The first line of a message, cut at a word near the end. */
export function previewLine(text: string): string {
	const line = text.split(/\n+/).map((part) => part.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*]\s+)/, "").replace(/\*\*|__|`/g, "").trim()).find(Boolean) ?? "";
	if (line.length <= PREVIEW_MAX) return line;
	const cut = line.slice(0, PREVIEW_MAX);
	const space = cut.lastIndexOf(" ");
	return `${(space > PREVIEW_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function orchestratorListState(link: HostedProjectRow["link"]): OrchestratorListState {
	if (orchestratorState(link) !== "running") return "off";
	if (link?.status === "needs_input") return "needs-you";
	if (link?.status === "working" || link?.status === "detecting" || link?.status === "spawning") return "working";
	return "idle";
}

function previewOf(row: HostedProjectRow, state: OrchestratorListState): string {
	if (!row.link?.id) return "Not started";
	if (state === "needs-you") return "Needs your input";
	if (state === "working") return "Working";
	return row.link.latestMessage ? previewLine(row.link.latestMessage) : "";
}

const timeOf = (at: string | null) => (at ? Date.parse(at) || 0 : 0);

/**
 * Splits a fleet's project rows: those a V2 machine shows as orchestrators,
 * newest first, and the rest in their own order.
 */
export function orchestratorListSections(rows: readonly HostedProjectRow[], modeOf: (hostId: string) => OrchestratorMode): { orchestrators: OrchestratorListRow[]; projects: HostedProjectRow[] } {
	const orchestrators: OrchestratorListRow[] = [];
	const projects: HostedProjectRow[] = [];
	for (const row of rows) {
		const presentation = orchestratorPresentation(modeOf(row.project.hostId), row.project.name, row.project.identity);
		if (presentation.kind !== "orchestrator") {
			projects.push(row);
			continue;
		}
		const state = orchestratorListState(row.link);
		orchestrators.push({
			row,
			name: presentation.name,
			look: presentation.look,
			character: presentation.character,
			preview: previewOf(row, state),
			at: row.link?.activityAt ?? row.activityAt ?? null,
			unread: Boolean(row.link?.unread),
			state,
		});
	}
	orchestrators.sort((a, b) => timeOf(b.at) - timeOf(a.at));
	return { orchestrators, projects };
}
