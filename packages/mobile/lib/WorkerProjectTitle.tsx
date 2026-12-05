import { MenuView, type MenuAction, type MenuComponentRef, type NativeActionEvent } from "@expo/ui/community/menu";
import { startTransition, useRef } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { haptics } from "./haptics";
import { useTheme, useThemeState } from "./ThemeProvider";
import { fontScaleCap, space, type } from "./tokens";
import { ALL_WORKER_PROJECTS, workerProjectOptions } from "./worker-controls";

/** The board's title for a project scope: "All" for every project, else the project's own label. */
export function workerBoardTitle(options: readonly { id: string; label: string }[], projectId: string): string {
	if (projectId === ALL_WORKER_PROJECTS) return "All";
	return options.find((option) => option.id === projectId)?.label ?? "All";
}

/**
 * The Workers board's title, centred in the bar, as its project filter: "All"
 * or the chosen project, with a chevron down, opening the system's menu of
 * projects with a check on the current one. A SwiftUI menu on iOS, a Material
 * dropdown on Android. Machines stay the chip row's to choose.
 */
export function WorkerProjectTitle({ projects, environmentId, projectId, onSelectProject }: {
	projects: readonly { id: string; name: string; hostId?: string; hostName?: string }[];
	environmentId: string;
	projectId: string;
	onSelectProject(projectId: string): void;
}) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const menu = useRef<MenuComponentRef>(null);
	const options = workerProjectOptions(projects, environmentId);
	const title = workerBoardTitle(options, projectId);
	// One project leaves nothing to choose: the title stands alone.
	const filterable = options.length > 2;
	const actions: MenuAction[] = options.map((option) => ({
		id: option.id,
		title: option.id === ALL_WORKER_PROJECTS ? "All" : option.label,
		state: option.id === projectId ? "on" : "off",
	}));
	const choose = ({ nativeEvent: { event } }: NativeActionEvent) => {
		if (event === projectId) return;
		haptics.select();
		// Rebuilding the board must not hold up the menu's dismissal.
		startTransition(() => onSelectProject(event));
	};
	const face = (
		<View style={styles.face}>
			<Text accessibilityRole="header" numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.title} style={[styles.title, { color: t.textPrimary }]}>{title}</Text>
			{filterable ? <AppSymbol name="chevronDown" size={13} color={t.textSecondary} weight="bold" /> : null}
		</View>
	);
	if (!filterable) return face;
	const a11y = {
		accessibilityRole: "button" as const,
		accessibilityLabel: `Workers, ${title === "All" ? "all projects" : title}`,
		accessibilityHint: "Chooses which project's workers are listed",
	};
	return (
		<MenuView ref={menu} actions={actions} colorScheme={scheme} title="Show workers from" onPressAction={choose} testID="worker-project-title">
			{Platform.OS === "android" ? (
				<Pressable {...a11y} onPress={() => menu.current?.show()}>{face}</Pressable>
			) : (
				<View accessible {...a11y}>{face}</View>
			)}
		</MenuView>
	);
}

const styles = StyleSheet.create({
	face: { flexDirection: "row", alignItems: "center", gap: space.xxs, maxWidth: 240, paddingVertical: space.xs, paddingHorizontal: space.sm },
	// The bar's own title: Apple's headline, as a navigation bar sets its title.
	title: { ...type.headline, fontFamily: "DMSans_600SemiBold", fontWeight: "600", flexShrink: 1 },
});
