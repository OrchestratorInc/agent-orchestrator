import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { PendingAgentSwitch } from "../agentSwitch";
import type { ChatTurnSettingsControlProps } from "../chat/ChatTurnSettingsControl.types";
import type { ChatModel, TurnSettings } from "../chat/types";
import { cloudSwitchSettings, withSwitchEffort } from "./agentSwitch";
import { savedAgentEffort } from "./turnSettings";

const NO_MODELS: ChatModel[] = [];

/**
 * What a Cloud chat's next agent runs on while its switch waits (`pending`) or
 * runs (`started`): `nextTurn` for the composer's effort control, and
 * `atSend` for the switch itself, so what is shown is what is sent.
 */
export function useCloudSwitchSettings({ orgId, sessionId, harness, pending, started, requesting, chatModels, onPick }: {
	orgId: string | undefined;
	sessionId: string;
	/** The agent running now. */
	harness: string;
	pending: PendingAgentSwitch | undefined;
	started: PendingAgentSwitch | undefined;
	/** True from when the switch's request is built until the switch is recorded as started. */
	requesting: RefObject<boolean>;
	chatModels: Readonly<Record<string, ChatModel[]>> | undefined;
	onPick(pick: PendingAgentSwitch): void;
}): { nextTurn: NonNullable<ChatTurnSettingsControlProps["otherAgents"]>["nextTurn"]; atSend(pick: PendingAgentSwitch): { pick: PendingAgentSwitch; settings: TurnSettings } } {
	const [remembered, setRemembered] = useState<{ scope: string; efforts: Readonly<Record<string, string | undefined>> }>();
	const target = pending?.harness;
	// The running agent is part of the scope: a switch away and back may have saved another level.
	const scope = `${orgId}/${sessionId}/${harness}`;
	useEffect(() => {
		if (!orgId || !target) return;
		let cancelled = false;
		void savedAgentEffort(orgId, sessionId, target).then((effort) => { if (!cancelled) setRemembered((held) => ({ scope, efforts: { ...(held?.scope === scope ? held.efforts : {}), [target]: effort } })); });
		return () => { cancelled = true; };
	}, [scope, orgId, sessionId, target]);
	const efforts = remembered?.scope === scope ? remembered.efforts : undefined;
	const latest = useRef({ pending, chatModels, efforts });
	latest.current = { pending, chatModels, efforts };
	// Read as the request is built: a send may have waited on an upload since it was tapped.
	const atSend = useCallback((tapped: PendingAgentSwitch) => {
		const now = latest.current;
		const pick = now.pending?.harness === tapped.harness ? now.pending : tapped;
		return { pick, settings: cloudSwitchSettings(pick, now.chatModels?.[pick.harness] ?? NO_MODELS, now.efforts?.[pick.harness]) };
	}, []);
	const nextTurn = useMemo(() => {
		const shown = pending ?? started;
		if (!shown) return undefined;
		const models = chatModels?.[shown.harness] ?? NO_MODELS;
		return {
			models,
			// A started switch says what it runs on: a level remembered here is not its.
			settings: cloudSwitchSettings(shown, models, pending ? efforts?.[shown.harness] : undefined),
			onSettings: async (next: TurnSettings) => {
				// Refused, so the effort control drops a level picked as the switch started; the pick can outlast that a moment.
				if (!pending || started || requesting.current) throw new Error("The switch has already started.");
				onPick(withSwitchEffort(pending, models, next));
			},
		};
	}, [chatModels, efforts, onPick, pending, requesting, started]);
	return { nextTurn, atSend };
}
