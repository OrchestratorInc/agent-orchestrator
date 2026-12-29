import { Stack } from "expo-router";
import { startTransition, type ReactElement } from "react";
import { Platform, type ColorValue } from "react-native";
import { haptics } from "./haptics";
import { PROJECT_WORDS, type ProjectWords } from "./orchestrator/words";
import { symbols } from "./symbols";
import { toolbarIcon } from "./toolbarIcon";
import { ALL_WORKER_PROJECTS, workerProjectLabel, workerProjectOptions } from "./worker-controls";

export type WorkerFilterMenuOptions = {
	/** The machine the board's chips have chosen, which the project choices follow. */
	selectedEnvironmentId: string;
	projects: readonly { id: string; name: string; hostId?: string; hostName?: string }[];
	selectedProjectId: string;
	onSelectProject: (projectId: string) => void;
	onSearch: () => void;
	/** The Android dot that marks a filtered board. */
	badgeColor: ColorValue;
	words?: ProjectWords;
};

/**
 * The Workers filter as one native header menu: Search, then the projects
 * (where there is more than one), with the system's own check on the current
 * choice. Machines are not in it: the board's row of
 * machine chips is the one place to choose a machine. The fallback for other
 * platforms and the shared tests: iOS draws its own in a 44pt circle
 * (./worker-filter-menu.ios), Android a Compose dropdown
 * (./worker-filter-menu.android).
 *
 * A function rather than a component: Stack.Toolbar reads its children by
 * element type, so what it is handed has to be the Stack.Toolbar.Menu itself.
 * Memoise the result; every new element registers the header's options again,
 * and a rebuild while the menu is open can close it under the finger.
 */
export function workerFilterMenu({
	selectedEnvironmentId,
	projects,
	selectedProjectId,
	onSelectProject,
	onSearch,
	badgeColor,
	words = PROJECT_WORDS,
}: WorkerFilterMenuOptions): ReactElement {
	const projectLabel = workerProjectLabel(projects, selectedProjectId, selectedEnvironmentId, words);
	const filtered = selectedProjectId !== ALL_WORKER_PROJECTS;
	const ios = Platform.OS === "ios";
	return (
		<Stack.Toolbar.Menu
			// A filtered board shows it in the glyph, not in colour alone: iOS fills
			// the symbol, Android badges it with Material's dot.
			icon={toolbarIcon(filtered ? { ios: "line.3.horizontal.decrease.circle.fill", android: "filter_list" } : "filter")}
			accessibilityLabel={filtered ? `Filter workers, filtered to ${projectLabel}` : "Filter workers"}
		>
			{filtered && !ios ? <Stack.Toolbar.Badge style={{ backgroundColor: badgeColor }} /> : null}
			<Stack.Toolbar.MenuAction icon={ios ? "magnifyingglass" : undefined} onPress={onSearch}>Search</Stack.Toolbar.MenuAction>
			{projects.length > 1 ? <Stack.Toolbar.Menu inline title={words.One}>
				{workerProjectOptions(projects, selectedEnvironmentId, words).map((project) => (
					<Stack.Toolbar.MenuAction
						key={project.id}
						icon={ios ? symbols[words.symbol].ios : undefined}
						isOn={project.id === selectedProjectId}
						onPress={() => {
							haptics.select();
							startTransition(() => onSelectProject(project.id));
						}}
					>
						{project.label}
					</Stack.Toolbar.MenuAction>
				))}
			</Stack.Toolbar.Menu> : null}
		</Stack.Toolbar.Menu>
	);
}
