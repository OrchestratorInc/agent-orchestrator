// An Orchestrator V2 orchestrator as the machine describes it: the name, look
// and objective the user gave it. Every project carries one on a V2-aware
// daemon; whether the app shows it as an orchestrator depends on the
// machine's mode (orchestratorMode.ts).
import { DEFAULT_BOT_CHARACTER, nextBotColor, parseBotLook, type BotCharacter } from "../../../shared/orchestrator/bot-look";
import type { OrchestratorMode } from "../orchestratorMode";

export type OrchestratorIdentity = {
	/** Its permanent id, set once the project is first used in V2. */
	orchestratorId?: string;
	/** Never empty: without a chosen name it is the project's. */
	name: string;
	/** The user chose the name. */
	nameSet: boolean;
	/** The look token ("blue" or "blue.tuner"). */
	color: string;
	objective?: string;
	/** The ready objective it was made from. */
	objectiveTemplate?: string;
	/** How it works toward the objective. */
	objectiveRules?: string;
	/** The user finished setting it up. */
	setUp: boolean;
	/** Its agent cannot run in Chat, so V2 shows it as a project. */
	chatUnsupported: boolean;
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** A project's `identity`, or undefined from a daemon before V2 or a payload missing its name. */
export function parseOrchestratorIdentity(raw: unknown): OrchestratorIdentity | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const value = raw as Record<string, unknown>;
	const name = text(value.name);
	if (!name) return undefined;
	const orchestratorId = text(value.orchestratorId);
	const objective = text(value.objective);
	const objectiveTemplate = objective ? text(value.objectiveTemplate) : "";
	const objectiveRules = objective ? text(value.objectiveRules) : "";
	return {
		...(orchestratorId ? { orchestratorId } : {}),
		name,
		nameSet: value.nameSet === true,
		color: text(value.color),
		...(objective ? { objective } : {}),
		...(objectiveTemplate ? { objectiveTemplate } : {}),
		...(objectiveRules ? { objectiveRules } : {}),
		setUp: value.setUp === true,
		chatUnsupported: value.chatUnsupported === true,
	};
}

/** How a machine's project orchestrator is shown: as a V2 orchestrator with a name and face, or as its project. */
export type OrchestratorPresentation =
	| { kind: "orchestrator"; name: string; look: string; character: BotCharacter; objective?: string; objectiveTemplate?: string; objectiveRules?: string }
	| { kind: "project"; name: string };

/**
 * A V2 machine shows each orchestrator under its own name and face, unless its
 * agent cannot chat. Everything else, a V1 machine and a daemon before V2, keeps
 * the project.
 */
export function orchestratorPresentation(mode: OrchestratorMode, projectName: string, identity: OrchestratorIdentity | undefined): OrchestratorPresentation {
	if (mode !== "v2" || !identity || identity.chatUnsupported) return { kind: "project", name: projectName };
	// A colour the machine did not send gets the palette's first, as a new orchestrator would.
	const look = identity.color || nextBotColor([]);
	return {
		kind: "orchestrator",
		name: identity.name,
		look,
		character: identity.color ? parseBotLook(identity.color).character : DEFAULT_BOT_CHARACTER,
		...(identity.objective ? { objective: identity.objective } : {}),
		...(identity.objectiveTemplate ? { objectiveTemplate: identity.objectiveTemplate } : {}),
		...(identity.objectiveRules ? { objectiveRules: identity.objectiveRules } : {}),
	};
}
