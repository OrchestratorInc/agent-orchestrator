import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { useRefreshActions } from "../useRefreshActions";
import { useCloud } from "../cloud/CloudProvider";
import { useCloudSessionOrg } from "../cloud/sessionOrg";
import { isCloudHost } from "../cloud/mapping";
import { holdFilesBackend, useHeldBackend } from "../heldBackend";
import { useAppSelector } from "../store";
import { subscribeConversationEvents } from "../chat/conversationEvents";
import { daemonFilesBackend, type FilesBackend } from "./backend";
import { cloudFilesBackend } from "./cloudBackend";

/**
 * The Files backend for the host this screen is scoped to: the paired
 * machine's daemon, or Orchestrator Cloud for a cloud session. Null until it
 * can first be reached; a machine's then stays through app switches and
 * reconnects, its calls waiting for the connection (see heldBackend); `signedOut` when it is Cloud and nobody is signed in, and
 * `unreachable` when Cloud failed to load, so the screen can say so and retry
 * rather than wait on a backend that is not coming.
 */
export function useFilesBackend(): { backend: FilesBackend | null; cloud: boolean; signedOut: boolean; unreachable?: { message: string; retrying: boolean; retry(): void } } {
	const config = useAppSelector((state) => state.config);
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const machine = useAppSelector((state) => state.machine);
	const { client, status, error, refresh } = useCloud();
	const { retry, retrying } = useRefreshActions(refresh, { scope: currentHostId ?? "" });
	const cloud = isCloudHost(currentHostId);
	// The session's own organization: one shared from another lives there.
	const { sessionId } = useLocalSearchParams<{ sessionId?: string }>();
	const orgId = useCloudSessionOrg(typeof sessionId === "string" ? sessionId : undefined).orgId;
	// Apart, so a machine's backend never changes with the Cloud account's state.
	const live = useMemo(() => !cloud && config ? daemonFilesBackend(config, undefined, (id, onChange) => subscribeConversationEvents(config, id, onChange)) : null, [cloud, config]);
	// Held for the machine, not its connection: an app switch drops the connection,
	// and a backend that went with it reset every Files screen (see heldBackend).
	const daemon = useHeldBackend(live, cloud ? "" : machine, holdFilesBackend);
	const remote = useMemo(() => cloud && orgId ? cloudFilesBackend(client, orgId) : null, [client, cloud, orgId]);
	const unreachable = cloud && status === "error" && !remote
		? { message: error ?? "Couldn't reach Orchestrator Cloud. Try again in a moment.", retry, retrying }
		: undefined;
	return { backend: cloud ? remote : daemon, cloud, signedOut: cloud && status === "signed-out", ...(unreachable ? { unreachable } : {}) };
}
