import type { BotCharacter, BotColor } from "../../lib/bot-palette";

/**
 * What a new orchestrator can start out working toward: ready-made templates, or one the user writes.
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
	{
		id: "migration-engineer",
		color: "blue" as BotColor,
		character: "arranger" as BotCharacter,
		title: "projectBots.objectives.migrationEngineer.title",
		subtitle: "projectBots.objectives.migrationEngineer.subtitle",
		text: "projectBots.objectives.migrationEngineer.text",
	},
	{
		id: "latency-optimizer",
		color: "amber" as BotColor,
		character: "trumpeter" as BotCharacter,
		title: "projectBots.objectives.latencyOptimizer.title",
		subtitle: "projectBots.objectives.latencyOptimizer.subtitle",
		text: "projectBots.objectives.latencyOptimizer.text",
	},
	{
		id: "cost-cutter",
		color: "green" as BotColor,
		character: "guitarist" as BotCharacter,
		title: "projectBots.objectives.costCutter.title",
		subtitle: "projectBots.objectives.costCutter.subtitle",
		text: "projectBots.objectives.costCutter.text",
	},
	{
		id: "metric-optimizer",
		color: "pink" as BotColor,
		character: "pianist" as BotCharacter,
		title: "projectBots.objectives.metricOptimizer.title",
		subtitle: "projectBots.objectives.metricOptimizer.subtitle",
		text: "projectBots.objectives.metricOptimizer.text",
	},
	{
		id: "ios-engineer",
		color: "blue" as BotColor,
		character: "singer" as BotCharacter,
		title: "projectBots.objectives.iosEngineer.title",
		subtitle: "projectBots.objectives.iosEngineer.subtitle",
		text: "projectBots.objectives.iosEngineer.text",
	},
	{
		id: "android-engineer",
		color: "green" as BotColor,
		character: "crash" as BotCharacter,
		title: "projectBots.objectives.androidEngineer.title",
		subtitle: "projectBots.objectives.androidEngineer.subtitle",
		text: "projectBots.objectives.androidEngineer.text",
	},
] as const;

export type OrchestratorObjective = (typeof ORCHESTRATOR_OBJECTIVES)[number];
/** A ready objective, or "own" for one the user writes. */
export type OrchestratorObjectiveId = OrchestratorObjective["id"] | "own";
