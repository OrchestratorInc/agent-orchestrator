import { GitPullRequest, Plus, ShieldCheck, Video } from "@/components/app-icons";

/** What a new orchestrator can start out working toward: three ready objectives, or one the user writes. */
export const ORCHESTRATOR_OBJECTIVES = [
	{
		id: "pr-reviewer",
		icon: GitPullRequest,
		title: "projectBots.objectives.prReviewer.title",
		subtitle: "projectBots.objectives.prReviewer.subtitle",
		text: "projectBots.objectives.prReviewer.text",
	},
	{
		id: "qa-engineer",
		icon: Video,
		title: "projectBots.objectives.qaEngineer.title",
		subtitle: "projectBots.objectives.qaEngineer.subtitle",
		text: "projectBots.objectives.qaEngineer.text",
	},
	{
		id: "security-engineer",
		icon: ShieldCheck,
		title: "projectBots.objectives.securityEngineer.title",
		subtitle: "projectBots.objectives.securityEngineer.subtitle",
		text: "projectBots.objectives.securityEngineer.text",
	},
	{ id: "scratch", icon: Plus, title: "projectBots.objectives.scratch", subtitle: undefined, text: undefined },
] as const;

export type OrchestratorObjective = (typeof ORCHESTRATOR_OBJECTIVES)[number];
export type OrchestratorObjectiveId = OrchestratorObjective["id"];
