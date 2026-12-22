import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { useUiStore } from "../stores/ui-store";

export function useLeftSidebarV2Enabled(): boolean {
	const legacySidebar = useUiStore((state) => state.legacySidebar);
	return useOrchestratorMode() === "v2" && !legacySidebar;
}
