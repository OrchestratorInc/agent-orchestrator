import { Box, Host, Icon, LazyRow, Row, Shape, Surface, Text } from "@expo/ui/jetpack-compose";
import { startTransition, useState } from "react";
import { background, clip, combinedClickable, height, padding, selectable, semantics, Shapes, size, testID } from "@expo/ui/jetpack-compose/modifiers";
import { freshnessAccessibilityLabel, freshnessColor, freshnessTone } from "./machineFreshness";
import { haptics } from "./haptics";
import { useTheme, useThemeState } from "./ThemeProvider";
import { materialDrawable } from "./toolbarIcon.android";
import { gutter, space } from "./tokens";
import { ALL_WORKER_ENVIRONMENTS, workerEnvironmentOptions } from "./worker-controls";
import type { WorkerEnvironmentFilterProps } from "./worker-environment-filter.types";

export type { WorkerEnvironmentFilterProps } from "./worker-environment-filter.types";

/** Material's filter-chip glyph size. */
const CHIP_ICON_SIZE = 18;
const CHIP_HEIGHT = 32;
const CHIP_CORNER = 8;
const CHIP_TARGET_PAD = 8;
/** The freshness dot, the same size as on the rows. */
const FRESHNESS_DOT = 7;

/**
 * The Workers board's machine filter as a row of Material 3 filter chips: "All
 * environments" and one chip per paired machine, scrolling sideways. The chosen
 * chip is checked as well as filled. A Surface, because FilterChip's own click
 * hides a long press.
 */
export function WorkerEnvironmentFilter({ environments, selectedEnvironmentId, onSelectEnvironment, onEditMachines }: WorkerEnvironmentFilterProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	// The tapped chip is checked at once, ahead of the board it asks for: the
	// board below is rebuilt for the new machine, which on a phone took seconds,
	// and the check waited for all of it. Kept only until the board first moves;
	// from then on the board says what is chosen, even if it moves back to
	// where the tap started (the tapped machine went away, say).
	const [tapped, setTapped] = useState<string>();
	const [boardSeen, setBoardSeen] = useState(selectedEnvironmentId);
	const boardMoved = boardSeen !== selectedEnvironmentId;
	if (boardMoved) {
		setBoardSeen(selectedEnvironmentId);
		setTapped(undefined);
	}
	const chosenId = !boardMoved && tapped !== undefined ? tapped : selectedEnvironmentId;
	const select = (environmentId: string) => {
		if (environmentId === chosenId) return;
		haptics.select();
		setTapped(environmentId);
		startTransition(() => onSelectEnvironment(environmentId));
	};
	const edit = () => {
		haptics.press();
		onEditMachines();
	};
	return (
		<Host matchContents={{ vertical: true }} colorScheme={scheme}>
			<LazyRow
				horizontalArrangement={{ spacedBy: space.sm }}
				verticalAlignment="center"
				contentPadding={{ start: gutter, end: gutter }}
				modifiers={[testID("worker-environment-strip")]}
			>
				{workerEnvironmentOptions(environments).map((environment) => {
					const all = environment.id === ALL_WORKER_ENVIRONMENTS;
					const selected = environment.id === chosenId;
					const tone = freshnessTone(environment.freshness);
					const ink = selected ? t.accent : t.textSecondary;
					// Choosing the chosen machine again goes back to every environment.
					const choose = () => select(selected && !all ? ALL_WORKER_ENVIRONMENTS : environment.id);
					return (
						<Surface
							key={environment.id}
							color={selected ? t.accentTint : "transparent"}
							contentColor={ink}
							shape={Shape.RoundedCorner({ cornerRadii: { topStart: CHIP_CORNER, topEnd: CHIP_CORNER, bottomStart: CHIP_CORNER, bottomEnd: CHIP_CORNER } })}
							// Material outlines only the chips that are not chosen.
							border={selected ? undefined : { width: 1, color: t.borderDefault }}
							modifiers={[
								padding(0, CHIP_TARGET_PAD, 0, CHIP_TARGET_PAD),
								height(CHIP_HEIGHT),
								clip(Shapes.RoundedCorner(CHIP_CORNER)),
								// For TalkBack's selected state; combinedClickable, inside it, takes the touches.
								selectable(selected, choose, "checkbox"),
								combinedClickable({ onClick: choose, onLongClick: edit }),
								// The dot is a picture; TalkBack hears its state with the name.
								...(tone ? [semantics({ contentDescription: `${environment.label}, ${freshnessAccessibilityLabel(environment.freshness)}` })] : []),
								testID(`worker-environment-chip-${environment.id}`),
							]}
						>
							<Row
								horizontalArrangement={{ spacedBy: space.sm }}
								verticalAlignment="center"
								modifiers={[height(CHIP_HEIGHT), padding(selected ? space.sm : space.lg, 0, tone ? space.md : space.lg, 0)]}
							>
								{selected ? <Icon source={materialDrawable("check")} size={CHIP_ICON_SIZE} tint={ink} /> : null}
								<Text maxLines={1} overflow="ellipsis" color={ink} style={{ typography: "labelLarge", fontFamily: "DMSans_500Medium" }}>
									{environment.label}
								</Text>
								{tone ? (
									<Box modifiers={[size(FRESHNESS_DOT, FRESHNESS_DOT), clip(Shapes.Circle), background(freshnessColor(t, tone)), testID(`worker-environment-freshness-${environment.id}`)]} />
								) : null}
							</Row>
						</Surface>
					);
				})}
			</LazyRow>
		</Host>
	);
}
