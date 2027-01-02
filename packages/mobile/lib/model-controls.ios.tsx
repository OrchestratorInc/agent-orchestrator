import { HStack, Image, Label, Menu, Section, Text, Toggle } from "@expo/ui/swift-ui";
import {
	accessibilityIdentifier,
	accessibilityLabel,
	backgroundOverlay,
	buttonStyle,
	clipShape,
	contentShape,
	disabled as disabledModifier,
	dynamicTypeSize,
	font,
	frame,
	lineLimit,
	menuOrder,
	padding,
	shapes,
	tint,
	truncationMode,
} from "@expo/ui/swift-ui/modifiers";
import type { ReactNode } from "react";
import { COMPOSER_DISC } from "./chat/composerStyles";
import { haptics } from "./haptics";
import type { IOSSymbol } from "./symbols";
import { useTheme } from "./ThemeProvider";
import { space, touchTarget } from "./tokens";

/*
 * The controls row both composers draw, the new task's and the chat's, so the
 * two cannot drift apart: who runs the turn in a capsule and the approval mode
 * as its symbol at the row's end (the effort's speedometer is effort-gauge's).
 * Each caller fills the capsule's menu with what it can change: the new task
 * every agent and its models, the chat the models of the agent it runs.
 */

/**
 * The controls row's own Dynamic Type ceiling, set on the row. The
 * capsule keeps the composer's discs' height and the row its touch target's:
 * past the first accessibility size the name grew taller than the capsule and
 * was cut off, and the approval symbol than the row. Up to that size the row
 * follows the user's setting; the field above it keeps the full one.
 */
export const controlsRowTypeSize = () => dynamicTypeSize({ max: "accessibility1" });

/**
 * One option in a menu. A Toggle is the system's checkable menu item: it draws
 * the checkmark and VoiceOver's selected state from `selected` alone, and
 * turning the current choice off again changes nothing.
 */
export function Choice({ label, systemImage, icon, selected, onChoose, unavailableReason, detail }: {
	label: string;
	unavailableReason?: string;
	/** A second line under the label, as the system menu draws a subtitle. */
	detail?: string;
	systemImage?: IOSSymbol;
	icon?: ReactNode;
	selected: boolean;
	onChoose: () => void;
}) {
	const onIsOnChange = (on: boolean) => {
		if (!on || unavailableReason) return;
		haptics.select();
		onChoose();
	};
	if (unavailableReason) return <Toggle isOn={false} onIsOnChange={onIsOnChange} modifiers={[disabledModifier(true)]}><Text>{label}</Text><Text>{unavailableReason}</Text></Toggle>;
	// A menu item's second Text is its subtitle; the Label keeps the glyph.
	if (detail) return <Toggle isOn={selected} onIsOnChange={onIsOnChange}><Label title={label} icon={icon} systemImage={icon ? undefined : systemImage} /><Text>{detail}</Text></Toggle>;
	return icon
		? <Toggle isOn={selected} onIsOnChange={onIsOnChange}><Label title={label} icon={icon} /></Toggle>
		: <Toggle isOn={selected} onIsOnChange={onIsOnChange} label={label} systemImage={systemImage} />;
}

/**
 * The model's capsule: the harness's mark, the model's name and the menu
 * arrow, filled, the chat composer's discs' height, inside a full touch target
 * so every point of the label opens the menu.
 */
export function ModelCapsuleLabel({ mark, title, compact = false }: {
	mark: ReactNode;
	title: string;
	/**
	 * The mark and the arrow alone, for a row with no room for the whole name: a
	 * name cut down to an ellipsis says nothing. VoiceOver still hears the name
	 * from the trigger's label. Ignored without a mark, which would leave nothing.
	 */
	compact?: boolean;
}) {
	const t = useTheme();
	const showsName = !compact || !mark;
	return (
		<HStack modifiers={[frame({ minHeight: touchTarget }), contentShape(shapes.rectangle())]}>
			<HStack spacing={space.xs} modifiers={[padding({ horizontal: space.md }), frame({ minHeight: COMPOSER_DISC, maxHeight: COMPOSER_DISC }), backgroundOverlay({ color: t.bgElevated }), clipShape("capsule")]}>
				{mark}
				{showsName ? <Text modifiers={[font({ textStyle: "subheadline", weight: "medium" }), lineLimit(1), truncationMode("tail")]}>{title}</Text> : null}
				<Image systemName="chevron.up.chevron.down" modifiers={[font({ textStyle: "caption2", weight: "semibold" })]} />
			</HStack>
		</HStack>
	);
}

/** The modifiers every trigger in the row shares, and its own name for VoiceOver and UI tests. */
export function useTriggerModifiers({ label, id, disabled }: { label: string; id: string; disabled: boolean }) {
	const t = useTheme();
	return [buttonStyle("plain"), menuOrder("fixed"), tint(t.textSecondary), disabledModifier(disabled), accessibilityLabel(label), accessibilityIdentifier(id)];
}

export type ApprovalChoice = { value: string; label: string; symbol: IOSSymbol; selected: boolean };

/** The approval mode as its symbol alone; the menu and VoiceOver name it. */
export function ApprovalMenu({ title = "Approval", choices, onChoose, disabled, id }: { title?: string; choices: readonly ApprovalChoice[]; onChoose: (value: string) => void; disabled: boolean; id: string }) {
	const selected = choices.find((choice) => choice.selected);
	return (
		<Menu
			label={<SymbolFace name={selected?.symbol ?? "checkmark.shield"} />}
			modifiers={useTriggerModifiers({ label: `${title}, ${selected?.label ?? "Auto"}`, id, disabled })}
		>
			<Section title={title}>
				{choices.map((choice) => <Choice key={choice.value} label={choice.label} systemImage={choice.symbol} selected={choice.selected} onChoose={() => onChoose(choice.value)} />)}
			</Section>
		</Menu>
	);
}

/** A symbol alone as a trigger's face, a full touch target square. */
function SymbolFace({ name }: { name: IOSSymbol }) {
	return <Image systemName={name} modifiers={[font({ textStyle: "subheadline", weight: "medium" }), frame({ width: touchTarget, height: touchTarget }), contentShape(shapes.rectangle())]} />;
}
