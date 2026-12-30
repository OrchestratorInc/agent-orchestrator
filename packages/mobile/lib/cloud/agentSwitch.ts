// Switching a Cloud session's agent, as the desktop's useCloudAgentSwitch
// does it. Pure — no React Native or Expo imports — so the rules stay
// unit-testable.
//
// The switch is the session's interface transition with a `targetHarness`:
// the same route as a switch between Chat and Terminal UI, keeping the
// session's interface. As in a local chat, choosing another agent in the
// composer's model menu only records the choice; the next message starts the
// switch and then goes to the new agent, which answers it.
import { findModelVariant, listsModelVariants, modelVariantEffort } from "../../../shared/models/model-variants";
import { requestedSwitchModel, type AgentSwitchTarget, type PendingAgentSwitch } from "../agentSwitch";
import type { SessionInterfaceTransition } from "../chat/api";
import type { AgentSwitchMenu } from "../chat/useAgentSwitchMenu";
import { readableModelId, turnSettingsRows, turnSettingTopic } from "../chat/turnSettingsModel";
import type { ChatModel, ConversationActivity, ConversationItem, ConversationSnapshot, TurnSettings } from "../chat/types";
import { modelFamilies } from "../modelAvailability";
import { withFallbackEffort } from "../modelEffort";
import { menuModelName } from "../spawnModel";
import { mobileInterfaceTransitionIsActive } from "../session/interfaceTransition";
import { cloudAgentLabel, isAgentConnected } from "./agents";
import type { CloudProviderConnection } from "./types";

/**
 * The agents a Cloud Chat session can be handed to: those the control plane
 * can switch to (`/me` agentSwitchHarnesses) that also run in Chat
 * (`chatHarnesses`), and that the person is signed in to on Cloud, as the new
 * task's menu requires. Never the running one.
 */
export function cloudAgentSwitchTargets({ switchable, chatHarnesses, connections, current }: {
	switchable: readonly string[] | undefined;
	chatHarnesses: readonly string[];
	connections: readonly CloudProviderConnection[];
	current: string;
}): AgentSwitchTarget[] {
	if (!current) return [];
	return (switchable ?? [])
		.filter((id, index, all) => all.indexOf(id) === index)
		.filter((id) => id !== current && chatHarnesses.includes(id) && isAgentConnected(connections, id))
		.map((id) => ({ id, label: cloudAgentLabel(id) }));
}

/**
 * Whether this person may switch the session's agent: only its creator, as
 * the new agent runs on their login and the control plane refuses anyone
 * else (an org admin included); never a shared, archived or terminal session.
 */
export function cloudAgentSwitchAllowed({ createdByUserId, meUserId, shared, terminated, chat }: {
	createdByUserId: string | undefined;
	meUserId: string | undefined;
	shared: boolean;
	terminated: boolean;
	chat: boolean;
}): boolean {
	return Boolean(meUserId && createdByUserId === meUserId && !shared && !terminated && chat);
}

/** The agent a transition hands the session to; undefined for a switch of interface only. */
export function agentSwitchTargetOf(transition: Pick<SessionInterfaceTransition, "targetHarness"> | undefined): string | undefined {
	return transition?.targetHarness?.trim() || undefined;
}

/**
 * Whether a started switch to `awaiting` is over for the composer: the session
 * reads as that agent, or the switch ended without handing it over (failed,
 * cancelled). Until then a message is the new agent's: Cloud drops a finished
 * switch from its status before the session is read again, while the old
 * agent's settings still show.
 */
export function agentSwitchSettled(awaiting: string, harness: string | undefined, transition: SessionInterfaceTransition | undefined): boolean {
	if (awaiting === harness) return true;
	return Boolean(transition && agentSwitchTargetOf(transition) === awaiting && !mobileInterfaceTransitionIsActive(transition) && transition.phase !== "completed");
}

/** The effort row of a picked agent's model, read as the composer reads a chat's; none for a model without levels. */
function switchEffortRow(harness: string, model: string | undefined, models: ChatModel[]) {
	const rows = turnSettingsRows({ harness, settings: { model }, controller: { state: "ready" }, capabilities: [] } as unknown as ConversationSnapshot, models, []);
	return rows.find((row) => row.kind === "select" && turnSettingTopic(row) === "effort");
}

/** The level a model id runs at: an id without one takes the level its family leaves free. */
function variantEffort(id: string, models: ChatModel[]): string | undefined {
	return findModelVariant(modelFamilies(models.map((model) => ({ ...model, label: model.displayName }))), id)?.variant.effort ?? modelVariantEffort(id);
}

/**
 * The model and effort a picked agent starts on: what the composer shows while
 * the switch waits, and what the switch sends. The effort is the one picked,
 * else the one the chat last ran that agent at (`remembered`), where the model
 * offers it, else the model's default. An AGY model's id carries its effort,
 * so there the level chooses the model sent, and `remembered` is a model id.
 */
export function cloudSwitchSettings(pick: PendingAgentSwitch, models: ChatModel[], remembered?: string): TurnSettings {
	const model = requestedSwitchModel(pick.model);
	const row = switchEffortRow(pick.harness, model, models);
	if (listsModelVariants(pick.harness)) {
		const variant = [pick.effort, remembered && variantEffort(remembered, models)]
			.map((level) => level && row?.choices.find((choice) => variantEffort(choice.value, models) === level)).find(Boolean);
		const sent = variant && !variant.selected ? variant.value : model;
		return sent ? { model: sent } : {};
	}
	const levels = row?.target.kind === "settings" && row.target.key === "reasoningEffort" ? row.choices : [];
	const reasoningEffort = [pick.effort, remembered].find((level) => level && levels.some((choice) => choice.value === level))
		?? withFallbackEffort(levels).find((choice) => choice.selected)?.value;
	return { ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) };
}

/** The pick after its effort was changed: `next` is what the composer's effort control saves. */
export function withSwitchEffort(pick: PendingAgentSwitch, models: ChatModel[], next: TurnSettings): PendingAgentSwitch {
	const model = requestedSwitchModel(pick.model);
	if (next.model && listsModelVariants(pick.harness)) return { ...pick, model: next.model, effort: variantEffort(next.model, models) };
	// The control saves the model's default as no pick; here it is one, over the remembered level.
	return { ...pick, effort: next.reasoningEffort ?? switchEffortRow(pick.harness, model, models)?.defaultValue };
}

/** The agent switch running now, for the transcript's "Switching" line. */
export function runningAgentSwitch(transition: SessionInterfaceTransition | undefined): SessionInterfaceTransition | undefined {
	return transition && agentSwitchTargetOf(transition) && mobileInterfaceTransitionIsActive(transition) ? transition : undefined;
}

/**
 * While an agent switch runs, the transcript ends with its "Switching" line,
 * as the desktop draws one, until the control plane's "Switched" line for it
 * arrives (`chat.agent_switched`, read by cloudConversationSnapshot).
 */
export function withRunningAgentSwitch(snapshot: ConversationSnapshot, running: SessionInterfaceTransition | undefined): ConversationSnapshot {
	const target = agentSwitchTargetOf(running);
	if (!running || !target) return snapshot;
	const switchedAt = Date.parse(running.createdAt);
	const arrived = snapshot.items.some((item) =>
		item.kind === "activity" && item.detail?.event === "provider_switch" && item.detail.switching !== true &&
		item.detail.targetHarness === target && Date.parse(item.createdAt) >= switchedAt);
	if (arrived) return snapshot;
	const last = snapshot.items.reduce((highest, item) => Math.max(highest, item.sequence), 0);
	const marker: ConversationActivity = {
		kind: "activity", id: `cloud-agent-switching-${running.id}`, sequence: last + 0.5, revision: 0,
		activityKind: "system", status: "running", summary: "Switching",
		detail: {
			event: "provider_switch", switching: true,
			sourceHarness: running.sourceHarness, targetHarness: target,
			sourceModel: running.sourceModel, targetModel: running.targetModel, targetEffort: running.targetReasoningEffort,
		},
		createdAt: running.createdAt,
	};
	return { ...snapshot, items: [...snapshot.items, marker] };
}

/**
 * Where the session's agent changed (`chat.agent_switched`): the "Switched"
 * line a local switch draws. A message sent while the switch ran was held for
 * the new agent, which answers it, so the line goes above that message, where
 * a local switch (done before its message is sent) draws it.
 */
export function placeAgentSwitched(items: ConversationItem[], activity: ConversationActivity, heldTurn: (turnId: string) => boolean): void {
	const held = items.findIndex((item) => item.kind === "message" && item.role === "user" && item.turnId !== undefined && heldTurn(item.turnId));
	if (held < 0) {
		items.push(activity);
		return;
	}
	activity.sequence = items[held].sequence - 0.5;
	items.splice(held, 0, activity);
}

/** The "Switched" line for a `chat.agent_switched` event's payload; undefined without both agents. */
export function agentSwitchedActivity(payload: Record<string, unknown>, sequence: number, createdAt: string): ConversationActivity | undefined {
	const text = (key: string) => {
		const value = payload[key];
		return typeof value === "string" && value.trim() ? value.trim() : undefined;
	};
	const sourceHarness = text("sourceHarness");
	const targetHarness = text("targetHarness");
	if (!sourceHarness || !targetHarness) return undefined;
	return {
		kind: "activity", id: `cloud-agent-switched-${sequence}`, sequence, revision: 1,
		activityKind: "system", status: "completed",
		summary: `Switched from ${cloudAgentLabel(sourceHarness)} to ${cloudAgentLabel(targetHarness)}`,
		detail: {
			event: "provider_switch", sourceHarness, targetHarness,
			sourceModel: text("sourceModel"), targetModel: text("targetModel"), targetEffort: text("targetReasoningEffort"),
		},
		createdAt,
	};
}

/** An agent switch that ended without its agent ever running here. */
export function agentSwitchDropped(transition: SessionInterfaceTransition | undefined): { id: string; harness: string } | undefined {
	const harness = agentSwitchTargetOf(transition);
	return transition && harness && (transition.phase === "failed" || transition.phase === "cancelled") ? { id: transition.id, harness } : undefined;
}

/** A failed agent switch's notice, in the agents' words, until it is dismissed. */
export function agentSwitchNotice(transition: SessionInterfaceTransition | undefined): string | undefined {
	const target = agentSwitchTargetOf(transition);
	if (!transition || !target || transition.noticeAcknowledgedAt) return undefined;
	if (transition.phase !== "failed" && transition.phase !== "recovery_required") return undefined;
	const lead = `Couldn't switch to ${cloudAgentLabel(target)}.`;
	if (transition.errorDetail) return `${lead} ${transition.errorDetail}`;
	return transition.sourceHarness ? `${lead} ${cloudAgentLabel(transition.sourceHarness)} keeps the session.` : lead;
}

/** The model a switch read from Cloud starts on, by name; its agent's default when it names none. */
export function switchModelLabel(pick: PendingAgentSwitch, menu: Pick<AgentSwitchMenu, "models" | "chatModels">): string {
	const model = requestedSwitchModel(pick.model);
	if (!model) return menu.models[pick.harness]?.defaultLabel ?? "Default model";
	const listed = menu.chatModels?.[pick.harness]?.find((item) => item.id === model);
	return listed ? menuModelName(listed.displayName) : readableModelId(model);
}
