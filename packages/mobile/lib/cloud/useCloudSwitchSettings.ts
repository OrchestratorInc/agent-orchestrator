import { useCallback, useEffect, useMemo, useState } from "react";
import type { PendingAgentSwitch } from "../agentSwitch";
import type { ChatTurnSettingsControlProps } from "../chat/ChatTurnSettingsControl.types";
import type { ChatModel, TurnSettings } from "../chat/types";
import { cloudSwitchSettings, withSwitchEffort } from "./agentSwitch";
import { savedAgentEffort } from "./turnSettings";

const NO_MODELS: ChatModel[] = [];

/**
 * What a Cloud chat's next agent runs on while its switch waits (`pending`) or
 * runs (`started`): `nextTurn` for the composer's effort control, and
 * `settingsOf` for the switch itself, so what is shown is what is sent.
 */
export function useCloudSwitchSettings({ orgId, sessionId, harness, pending, started, chatModels, onPick }: {
	orgId: string | undefined;
	sessionId: string;
	/** The agent running now. */
	harness: string;
	pending: PendingAgentSwitch | undefined;
	started: PendingAgentSwitch | undefined;
	chatModels: Readonly<Record<string, ChatModel[]>> | undefined;
	onPick(pick: PendingAgentSwitch): void;
}): { nextTurn: NonNullable<ChatTurnSettingsControlProps["otherAgents"]>["nextTurn"]; settingsOf(pick: PendingAgentSwitch): TurnSettings } {
	const [remembered, setRemembered] = useState<{ key: string; effort?: string }>();
	const target = pending?.harness;
	// The running agent is part of the key: a switch away and back may have saved another level.
	const key = `${orgId}/${sessionId}/${harness}/${target}`;
	useEffect(() => {
		if (!orgId || !target) return;
		let cancelled = false;
		void savedAgentEffort(orgId, sessionId, target).then((effort) => { if (!cancelled) setRemembered({ key, effort }); });
		return () => { cancelled = true; };
	}, [key, orgId, sessionId, target]);
	const effort = remembered?.key === key ? remembered.effort : undefined;
	const settingsOf = useCallback((pick: PendingAgentSwitch) => cloudSwitchSettings(pick, chatModels?.[pick.harness] ?? NO_MODELS, effort), [chatModels, effort]);
	const nextTurn = useMemo(() => {
		const shown = pending ?? started;
		if (!shown) return undefined;
		const models = chatModels?.[shown.harness] ?? NO_MODELS;
		return {
			models,
			// A started switch says what it runs on: a level remembered here is not its.
			settings: pending ? settingsOf(pending) : cloudSwitchSettings(shown, models),
			onSettings: async (next: TurnSettings) => { if (pending) onPick(withSwitchEffort(pending, models, next)); },
		};
	}, [chatModels, onPick, pending, settingsOf, started]);
	return { nextTurn, settingsOf };
}
