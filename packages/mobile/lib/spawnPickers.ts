import { useCallback, useEffect, useMemo, useRef } from "react";
import { approvalChoiceCopy, approvalLook } from "./chat/approvalCopy";
import type { ApprovalMode, ChatConfigOption } from "./chat/types";
import { permissionChoices as chatPermissionChoices } from "./chat/useChatPermissions";
import type { PermissionChoice } from "./permission-picker";
import type { SpawnComposerControlsProps } from "./spawn-composer-controls.types";
import { useEffortSliderSwitch } from "./useEffortSlider";

/** The approval modes a new task can start in, as the chat's permission picker lists them. */
export function spawnPermissionChoices(harness: string, modes: SpawnComposerControlsProps["approvalModes"], current: string, template?: readonly ChatConfigOption[]): PermissionChoice[] {
	// The agent's own modes by its own names, as the chat lists them, from the
	// settings it last reported in a chat (permissionChoices, the chat's own).
	// New task sends AO's mode, so each of the agent's choices stands for the
	// AO mode it applies; a mode it names none of keeps AO's words.
	if (template?.length) {
		const snapshot: Parameters<typeof chatPermissionChoices>[0] = { harness, settings: { approvalMode: current as ApprovalMode }, capabilities: ["config_options"], controller: { state: "ready" } };
		const named = chatPermissionChoices(snapshot, [], [...template]).choices;
		const offered = new Set(modes.map((mode) => mode.id));
		const own = named.filter((choice) => choice.permissionMode && offered.has(choice.permissionMode));
		if (own.length) {
			const ids = new Set(own.map((choice) => choice.permissionMode));
			return [
				...own.map((choice) => ({ value: choice.permissionMode!, label: choice.label, description: choice.description, selected: choice.permissionMode === current, look: choice.look })),
				...spawnPermissionChoices(harness, modes.filter((mode) => !ids.has(mode.id as ApprovalMode)), current),
			];
		}
	}
	return modes.map((mode) => ({
		value: mode.id,
		label: mode.label,
		description: approvalChoiceCopy(harness, mode.id as ApprovalMode)?.description,
		selected: mode.id === current,
		look: approvalLook(harness, mode.id as ApprovalMode),
	}));
}

/**
 * The new task's effort slider and permission picker, the chat's own, over
 * the keyboard. Opening one puts the other away, and typing puts both away,
 * as in chat.
 */
export function useSpawnPickers({ harness, approvalModes, approvalMode, onSelectApprovalMode, prompt, settingsTemplate, focused = true }: Pick<
	SpawnComposerControlsProps,
	"harness" | "approvalModes" | "approvalMode" | "onSelectApprovalMode" | "prompt" | "settingsTemplate" | "focused"
>) {
	const effortSlider = useEffortSliderSwitch();
	const permissionSlider = useEffortSliderSwitch();
	useEffect(() => {
		effortSlider.setOpen(false);
		permissionSlider.setOpen(false);
	}, [prompt, focused, effortSlider, permissionSlider]);

	const latest = useRef({ approvalMode, onSelectApprovalMode });
	latest.current = { approvalMode, onSelectApprovalMode };
	const permissionChoices = useMemo(() => spawnPermissionChoices(harness, approvalModes, approvalMode, settingsTemplate), [harness, approvalModes, approvalMode, settingsTemplate]);
	const choosePermission = useCallback((value: string) => {
		const { approvalMode: current, onSelectApprovalMode: select } = latest.current;
		if (value !== current) select(value);
	}, []);

	return {
		effortSlider,
		permissions: { slider: permissionSlider, choices: permissionChoices, choose: choosePermission },
		/** For a trigger: put the other away. */
		closeAllBut: (keep: "effort" | "permissions") => {
			if (keep !== "effort") effortSlider.setOpen(false);
			if (keep !== "permissions") permissionSlider.setOpen(false);
		},
	};
}
