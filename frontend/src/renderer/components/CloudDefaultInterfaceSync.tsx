import { useEffect } from "react";
import { useCloudCp } from "../hooks/useCloudCp";
import { useSettings } from "../hooks/useSettings";
import { cloudDefaultInterfaceMode } from "../lib/cloud-session-create";
import { isWebApp } from "../lib/web-app";

/**
 * Keeps the control plane's copy of the user's "Default session interface"
 * current (PUT /me/default-interface), so the workers an orchestrator spawns
 * start in the interface chosen now, not the one chosen when the orchestrator
 * was created. It sends the setting when the user connects to Cloud and each
 * time it changes. A control plane without the route answers an error that is
 * ignored: its orchestrators keep the default they were created with.
 */
export function CloudDefaultInterfaceSync() {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const { settings } = useSettings();
	const mode = settings ? cloudDefaultInterfaceMode(settings) : null;
	useEffect(() => {
		if (isWebApp || !ready || mode === null) return;
		const controller = new AbortController();
		client.putDefaultInterface({ interfaceMode: mode }, { signal: controller.signal }).catch(() => undefined);
		return () => controller.abort();
	}, [client, ready, baseUrl, userId, mode]);
	return null;
}
