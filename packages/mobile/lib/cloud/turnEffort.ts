import { fallbackEffortIndex, PERSISTENT_EFFORT } from "../modelEffort";
import { cloudSessionModel } from "./conversation";
import type { CloudChatModel, CloudSession } from "./types";

type SessionEffort = Pick<CloudSession, "model" | "currentModel" | "currentReasoningEffort"> & { harness?: string };
type TurnPick = { model?: string; reasoningEffort?: string; fastMode?: boolean };

/** The level the session's turns run at, its owner's Chat pick else the one it launched with; none for the model's default. */
function sessionEffort(session: SessionEffort): string | undefined {
	const effort = session.currentReasoningEffort?.trim() ?? "";
	return effort && effort.toLowerCase() !== "default" ? effort : undefined;
}

/** The listed model a turn on `model` runs: the agent's default model when none is named. */
function listedModel(models: readonly CloudChatModel[], model: string | undefined): CloudChatModel | undefined {
	return models.find((item) => item.id === model) ?? (model ? undefined : models.find((item) => item.default));
}

/** A level as `model` can run it: Persistent only where its list offers it, as Cloud refuses it anywhere else. */
export function offeredEffort(models: readonly CloudChatModel[], model: string | undefined, effort: string | undefined): string | undefined {
	return effort === PERSISTENT_EFFORT && !listedModel(models, model)?.efforts?.includes(effort) ? undefined : effort;
}

/**
 * A cloud chat's models, with the session's own level as the default of the
 * model it runs, while the chat stays on that model. A worker's list names as
 * a model's default the level its Claude session holds now, which a woken
 * worker resets to Claude Code's own: the chat then showed Medium on a session
 * started at High, and picking that level saved no pick.
 */
export function withSessionEffort(models: CloudChatModel[], session: SessionEffort, settings: TurnPick): CloudChatModel[] {
	const effort = sessionEffort(session);
	const sessionModel = cloudSessionModel(session);
	if (!effort) return models;
	const target = listedModel(models, sessionModel);
	// By entry, not id: the default row picked by name is the model a session naming none runs.
	if (settings.model !== undefined && settings.model !== sessionModel && listedModel(models, settings.model) !== target) return models;
	if (!target?.efforts?.includes(effort) || target.defaultEffort === effort) return models;
	return models.map((model) => model === target ? { ...model, defaultEffort: effort } : model);
}

/**
 * The model, effort and Fast mode a cloud chat turn carries: the ones its composer
 * shows, as the desktop's chat sends. A turn without them runs whatever the
 * worker's Claude session holds, which after a wake is Claude Code's default.
 * `models` are withSessionEffort's.
 */
export function cloudTurnSettings(models: readonly CloudChatModel[], session: SessionEffort, settings: TurnPick): TurnPick {
	const model = settings.model ?? cloudSessionModel(session);
	const listed = listedModel(models, model);
	const picked = offeredEffort(models, model, settings.reasoningEffort);
	if (listed?.unavailableReason && !settings.model) return picked ? { reasoningEffort: picked } : {};
	const levels = listed?.efforts?.filter((level) => level.toLowerCase() !== "default") ?? [];
	const shown = picked
		?? (!listed ? (model === cloudSessionModel(session) ? offeredEffort(models, model, sessionEffort(session)) : undefined)
			: levels.length ? listed.defaultEffort ?? levels[fallbackEffortIndex(levels)] : undefined);
	return {
		...(model ? { model } : {}),
		...(shown ? { reasoningEffort: shown } : {}),
		...(settings.fastMode && listed?.supportsFast ? { fastMode: true } : {}),
	};
}
