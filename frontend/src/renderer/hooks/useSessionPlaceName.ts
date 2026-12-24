import { useTranslation } from "react-i18next";
import type { WorkspaceSession } from "../types/workspace";
import { useProjectComputers } from "./useOrchestratorPlaces";
import { useSavedRemoteHosts } from "./useSavedRemoteHosts";

/**
 * What a list of workers from several places calls the one a worker runs on, as
 * the sidebar does: "Cloud", a remote host's own name, nothing for this computer.
 */
export function useSessionPlaceName(): (session: Pick<WorkspaceSession, "cloud" | "hostId">) => string | undefined {
	const { t } = useTranslation();
	const enabled = useProjectComputers();
	const hosts = useSavedRemoteHosts();
	return ({ cloud, hostId }) => {
		if (!enabled) return undefined;
		if (cloud) return t("shell.cloudProjectBadge");
		return hostId ? hosts.find((host) => host.hostId === hostId)?.label ?? hostId : undefined;
	};
}
