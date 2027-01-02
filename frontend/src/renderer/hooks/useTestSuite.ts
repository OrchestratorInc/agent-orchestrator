import { LOCAL_HOST, type HostId } from "../lib/hosts";
import { useUiStore } from "../stores/ui-store";
import { useOffWithDeveloperMode } from "./useOffWithDeveloperMode";
import { useSettings } from "./useSettings";

/** The Test suite preview, a Developer mode switch: agents test their change with `ao verify`, on the machine chosen for new agents. */
export function useTestSuite(): boolean {
	const developerMode = useUiStore((state) => state.developerMode);
	const { settings } = useSettings();
	return developerMode && settings?.testSuite === true;
}

/** Turns Test suite off with Developer mode, so agents and the `ao` commands work as without it. */
export function useTestSuiteFollowsDeveloperMode(): void {
	const developerMode = useUiStore((state) => state.developerMode);
	const { settings } = useSettings();
	useOffWithDeveloperMode(settings?.testSuite === true, developerMode, "/api/v1/settings/test-suite");
}

/** The machine chosen for new agents. The choice is part of Test suite: without it they start here. */
export function useDefaultHost(): HostId {
	const testSuite = useTestSuite();
	return useUiStore((state) => (testSuite ? state.defaultHost : LOCAL_HOST));
}
