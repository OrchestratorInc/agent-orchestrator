import { useTranslation } from "react-i18next";
import { canMoveToCloud } from "../lib/cloud-suggestions/hooks";
import { LOCAL_HOST } from "../lib/hosts";
import { moveKey, useMoveStore } from "../lib/move-runner";
import { useUiStore } from "../stores/ui-store";
import { isOrchestratorSession, sessionIsActive, STANDALONE_WORKSPACE_ID, type WorkspaceSession } from "../types/workspace";
import { useCanMoveSessionHere } from "./useCanMoveSessionHere";
import { useCloudGate } from "./useCloudGate";
import { useMoveSession, useMoveTargets } from "./useMoveSession";
import { useSavedRemoteHosts } from "./useSavedRemoteHosts";

/** A place a session can run. */
export type MovePlace = {
	/** `local`, `cloud`, or a remote host's id. */
	id: string;
	kind: "local" | "cloud" | "host";
	label: string;
	/** Why it can't be picked now, such as a host that is offline. */
	note?: string;
	/** Absent where the session can't move to. */
	move?: () => void;
};

export type MovePlaces = {
	places: MovePlace[];
	current: string;
	moving: boolean;
	/** The last move that did not work, and the same move again. */
	retry?: { message: string; run: () => void };
};

/**
 * Every place a session can run and how it gets there: this computer, Cloud,
 * and each remote host that has its project. A host that is offline stays
 * listed, so it is clear where the work could go once it is back. Moves to and
 * from Cloud open the dialog that says what moves; moves between computers
 * start at once.
 */
export function useMovePlaces(session: WorkspaceSession): MovePlaces {
	const { t } = useTranslation();
	const openMoveSession = useUiStore((state) => state.openMoveSession);
	const { cloudEnabled } = useCloudGate(!session.hostId);
	const canMoveHere = useCanMoveSessionHere(session);
	const betweenComputers = sessionIsActive(session) && !session.cloud && !session.movedTo && !session.moveStarted
		&& !isOrchestratorSession(session) && Boolean(session.workspaceId) && session.workspaceId !== STANDALONE_WORKSPACE_ID;
	const { targets } = useMoveTargets(betweenComputers ? session : undefined, { cachedOnly: true });
	const actions = useMoveSession(session);
	const move = useMoveStore((state) => state.moves[moveKey(session.hostId, session.id)]);
	const hosts = useSavedRemoteHosts();
	const current = session.cloud ? "cloud" : session.hostId ?? "local";
	const targetOn = (hostId: string) => targets.find((target) => target.hostId === hostId);
	const here = targetOn(LOCAL_HOST);
	const toCloud = cloudEnabled && canMoveToCloud(session);

	const places: MovePlace[] = [];
	if (current === "local" || canMoveHere || here) {
		places.push({
			id: "local", kind: "local", label: t("remote.thisComputer"),
			move: canMoveHere ? () => openMoveSession(session) : here && actions ? () => actions.choose(here) : undefined,
		});
	}
	if (current === "cloud" || toCloud) {
		places.push({ id: "cloud", kind: "cloud", label: t("shell.cloudProjectBadge"), move: toCloud ? () => openMoveSession(session) : undefined });
	}
	for (const host of hosts) {
		const connected = host.status === "connected";
		const target = targetOn(host.hostId);
		// A connected host without the project can't take the session; an offline one may have it.
		if (host.hostId !== current && (connected ? !target : !betweenComputers)) continue;
		places.push({
			id: host.hostId, kind: "host", label: host.label,
			...(connected ? {} : { note: t("workerPlace.offline") }),
			move: connected && target && actions ? () => actions.choose(target) : undefined,
		});
	}
	return {
		places,
		current,
		moving: move?.phase === "waiting" || move?.phase === "moving",
		...(move?.phase === "failed" && actions
			? { retry: { message: t("moveSession.failed", { host: move.targetLabel, message: move.error?.message ?? "" }), run: () => actions.retry() } }
			: {}),
	};
}
