import { useCallback, useMemo, useRef } from "react";
import { isDontAskChoice } from "../../../shared/chat/config-options";
import type { PermissionChoice } from "../permission-picker";
import { useOrchestratorChat } from "./orchestratorChatContext";
import { useEffortSliderSwitch } from "../useEffortSlider";
import { approvalChoiceCopy, approvalLook, approvalOrder } from "./approvalCopy";
import type { ChatTurnSettingsControlProps } from "./ChatTurnSettingsControl.types";
import { READ_ONLY_CHOICE, turnSettingsRows, turnSettingTopic, turnSettingWrite, type TurnSettingRow } from "./turnSettingsModel";
import type { ActivityDetail, ApprovalMode, ChatConfigOption, ChatModel, ConversationSnapshot } from "./types";

/**
 * The chat's permission mode for the picker over the composer: AO's approvals
 * or the provider's own permission choices, whichever the conversation uses,
 * each with the look of the mode it applies. Whether the picker is open lives
 * in its switch, not in the composer's state, as the effort slider's does.
 */
export function permissionChoices(snapshot: Pick<ConversationSnapshot, "harness" | "settings" | "capabilities" | "controller" | "modelReroute">, models: ChatModel[], options: ChatConfigOption[]): { row: TurnSettingRow | undefined; choices: (PermissionChoice & { permissionMode?: ApprovalMode })[] } {
	const row = turnSettingsRows(snapshot as ConversationSnapshot, models, options).find((item) => item.kind === "select" && turnSettingTopic(item) === "permissions");
	const choices = row?.choices.map((choice) => ({
		value: choice.value,
		label: choice.label,
		description: choice.description,
		selected: choice.selected,
		look: choice.permissionMode ? approvalLook(snapshot.harness, choice.permissionMode) : undefined,
		refuses: !choice.permissionMode && isDontAskChoice({ value: choice.value, name: choice.label }),
		permissionMode: choice.permissionMode,
	})) ?? [];
	return { row, choices };
}

const NO_CHOICES: PermissionChoice[] = [];

/** A V2 orchestrator's chat runs with permissions bypassed, when its agent can run so. */
export function permissionsFixed(orchestratorV2: boolean, harness: string | undefined): boolean {
	return orchestratorV2 && (!harness || approvalOrder(harness).includes("bypass-permissions"));
}

export type PendingSwitchPermissions = {
	harness: string;
	label: string;
	approvalMode?: ApprovalMode;
	modes?: readonly ApprovalMode[];
	onPick(mode: ApprovalMode): void;
};

export function pendingSwitchChoices(pending: PendingSwitchPermissions, chatMode: ApprovalMode | "ask"): { choices: PermissionChoice[]; mode: ApprovalMode; note?: string } {
	if (pending.harness === "codex" && chatMode === "ask") return { choices: [READ_ONLY_CHOICE], mode: "default", note: READ_ONLY_CHOICE.description };
	const runs = (mode: ApprovalMode) => !pending.modes || pending.modes.includes(mode);
	const wanted = pending.approvalMode ?? (chatMode === "ask" ? "default" : chatMode);
	const mode = runs(wanted) ? wanted : pending.modes?.[0] ?? wanted;
	const unsupported = `${pending.label} can't run in this mode`;
	const choices = approvalOrder(pending.harness).map((value) => {
		const copy = approvalChoiceCopy(pending.harness, value);
		return {
			value,
			label: copy.label,
			description: runs(value) ? copy.description : unsupported,
			selected: value === mode,
			look: approvalLook(pending.harness, value),
			disabled: !runs(value),
		};
	});
	const note = mode === wanted ? undefined
		: `${pending.label} can't run in ${approvalChoiceCopy(pending.harness, wanted).label}. It will start in ${approvalChoiceCopy(pending.harness, mode).label}.`;
	return { choices, mode, note };
}

// The mode the daemon restores on the next switch (switchPermissionsFrom).
export function switchBackMode(snapshot: Pick<ConversationSnapshot, "harness" | "items">, mode: ApprovalMode | "ask"): ApprovalMode | "ask" | undefined {
	let detail: ActivityDetail | undefined;
	for (let index = snapshot.items.length - 1; index >= 0 && !detail; index--) {
		const item = snapshot.items[index];
		if (item.kind === "activity" && (item.detail?.event === "provider_switch" || item.detail?.event === "context_reset")) detail = item.detail;
	}
	return detail && detail.targetHarness === snapshot.harness && detail.permissionMode === mode ? detail.chatPermissionMode : undefined;
}

export function useChatPermissions({ snapshot, models, options, disabled, onSettings, onOption, pendingSwitch }: ChatTurnSettingsControlProps & { pendingSwitch?: PendingSwitchPermissions | null }) {
	const chat = useMemo(() => permissionChoices(snapshot, models, options), [snapshot, models, options]);
	const { row } = chat;
	// The mode the chat runs in now: the agent's own choice's, else AO's setting.
	const runningMode = chat.choices.find((choice) => choice.selected)?.permissionMode ?? snapshot.settings.approvalMode ?? (snapshot.settings.readOnly ? "ask" : "default");
	const chatMode = useMemo(() => snapshot.codexReadOnly && pendingSwitch?.harness === "codex" ? "ask" : switchBackMode(snapshot, runningMode) ?? runningMode, [snapshot, runningMode, pendingSwitch?.harness]);
	const pending = useMemo(() => (pendingSwitch ? pendingSwitchChoices(pendingSwitch, chatMode) : undefined), [pendingSwitch, chatMode]);
	// A V2 orchestrator runs with permissions bypassed when its agent can, so it offers no mode.
	const fixed = permissionsFixed(useOrchestratorChat().v2, pendingSwitch?.harness ?? snapshot.harness);
	const choices = pendingSwitch === null || fixed ? NO_CHOICES : pending?.choices ?? chat.choices;
	const latest = useRef<(value: string) => void>(() => {});
	latest.current = (value) => {
		// With another agent picked, a mode is the switch's own, saved with it.
		if (pendingSwitch === null || fixed) return;
		if (pendingSwitch) {
			const picked = pending?.choices.find((choice) => choice.value === value);
			if (picked && !picked.disabled && picked !== READ_ONLY_CHOICE) pendingSwitch.onPick(value as ApprovalMode);
			return;
		}
		if (!row || row.choices.find((choice) => choice.value === value)?.selected) return;
		const write = turnSettingWrite(snapshot.settings, row, value);
		void (write.kind === "option" ? onOption(write.id, write.value) : onSettings(write.settings)).catch(() => {});
	};
	// Stable, so the picker's memoised host is left alone while the composer
	// re-renders under a streaming reply.
	const choose = useCallback((value: string) => latest.current(value), []);
	const slider = useEffortSliderSwitch();
	const close = useCallback(() => slider.setOpen(false), [slider]);
	return { choices, note: pending ? pending.note : runningMode === "ask" ? READ_ONLY_CHOICE.description : undefined, slider, busy: Boolean(disabled), close, choose };
}
