import type { BotCharacter, BotColor } from "../../lib/bot-palette";

/**
 * What a new orchestrator can start out working toward: three ready objectives, or one the user writes.
 * Each ready one comes with its own bot, so picking it also picks how the orchestrator looks.
 */
export const ORCHESTRATOR_OBJECTIVES = [
	{
		id: "pr-reviewer",
		color: "violet" as BotColor,
		character: "listener" as BotCharacter,
		title: "projectBots.objectives.prReviewer.title",
		subtitle: "projectBots.objectives.prReviewer.subtitle",
		text: "projectBots.objectives.prReviewer.text",
	},
	{
		id: "qa-engineer",
		color: "teal" as BotColor,
		character: "tuner" as BotCharacter,
		title: "projectBots.objectives.qaEngineer.title",
		subtitle: "projectBots.objectives.qaEngineer.subtitle",
		text: "projectBots.objectives.qaEngineer.text",
	},
	{
		id: "security-engineer",
		color: "orange" as BotColor,
		character: "drummer" as BotCharacter,
		title: "projectBots.objectives.securityEngineer.title",
		subtitle: "projectBots.objectives.securityEngineer.subtitle",
		text: "projectBots.objectives.securityEngineer.text",
	},
] as const;

export type OrchestratorObjective = (typeof ORCHESTRATOR_OBJECTIVES)[number];
/** A ready objective, or "own" for one the user writes. */
export type OrchestratorObjectiveId = OrchestratorObjective["id"] | "own";
