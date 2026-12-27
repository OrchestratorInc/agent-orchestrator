import { useSettings } from "../hooks/useSettings";
import { useUiStore } from "../stores/ui-store";
import { orchestratorModeSnapshot } from "./orchestrator-mode-snapshot";

export function useLeftSidebarV2Enabled(): boolean {
	const legacySidebar = useUiStore((state) => state.legacySidebar);
	const { settings } = useSettings();
	const mode = settings ? settings.orchestratorMode : orchestratorModeSnapshot();
	return mode === "v2" && !legacySidebar;
}
