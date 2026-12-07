import { useUiStore } from "../stores/ui-store";
import { noteUpgradeSource, type CloudUpgradeSource } from "./cloud-telemetry";

/**
 * Opens Settings on Plans (Upgrade) and notes where the visit came from, so
 * cloud_upgrade_viewed records its real entry instead of "settings".
 */
export function openCloudUpgrade(source: CloudUpgradeSource, now = Date.now()): void {
	noteUpgradeSource(source, now);
	useUiStore.getState().openGlobalSettings("billing");
}
