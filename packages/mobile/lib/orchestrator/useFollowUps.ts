import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { userFacingError } from "../connectionError";
import type { OrchestratorBackend } from "./backend";
import type { FollowUp } from "./followUps";

export type FollowUps = {
	/** Undefined until read. */
	list?: readonly FollowUp[];
	/** Why it could not be read, when nothing was read before. */
	error?: string;
	read(): void;
	/** Rejects with words to show when it could not be removed. */
	remove?(id: string): Promise<void>;
};

export type ChatFollowUps = FollowUps & { onManage?(): void };

/** Its chat's reminders and watches, for the turns that set them up or were woken by them. */
export const FollowUpsContext = createContext<ChatFollowUps | undefined>(undefined);

/** A project orchestrator's reminders and watches, read each time `active` turns on or `revision` changes, and after a removal. Nothing polls. */
export function useFollowUps({ backend, projectId, active, revision, readOnly = false }: {
	backend: OrchestratorBackend | undefined;
	projectId: string | undefined;
	active: boolean;
	revision?: string;
	readOnly?: boolean;
}): FollowUps {
	const [read, setRead] = useState<{ of: string; list?: readonly FollowUp[]; error?: string }>();
	const [asked, setAsked] = useState(0);
	// Cloud's backend is made again whenever the account is read: that alone asks for nothing.
	const latest = useRef(backend);
	useEffect(() => { latest.current = backend; }, [backend]);
	const offered = Boolean(backend?.listFollowUps);
	useEffect(() => {
		const list = latest.current?.listFollowUps;
		if (!active || !offered || !list || !projectId) return;
		let current = true;
		list(projectId)
			.then((next) => { if (current) setRead((before) => before?.of === projectId && !before.error && JSON.stringify(before.list) === JSON.stringify(next) ? before : { of: projectId, list: next }); })
			// What was read before still stands.
			.catch((cause) => { if (current) setRead((before) => (before?.of === projectId && before.list ? before : { of: projectId, error: userFacingError(cause) })); });
		return () => { current = false; };
	}, [active, asked, offered, projectId, revision]);
	const again = useCallback(() => setAsked((count) => count + 1), []);
	const removable = Boolean(backend?.cancelFollowUp) && !readOnly;
	const remove = useCallback(async (id: string) => {
		const cancel = latest.current?.cancelFollowUp;
		if (!cancel || !projectId) return;
		try {
			await cancel(projectId, id);
			setRead((before) => before && { ...before, list: before.list?.filter((followUp) => followUp.id !== id) });
		} catch (cause) {
			throw new Error(userFacingError(cause) || "Couldn't remove it.");
		} finally {
			// A read already under way may still list it, and one that failed to go may have fired.
			again();
		}
	}, [again, projectId]);
	const shown = read?.of === projectId ? read : undefined;
	return useMemo(() => ({ list: shown?.list, error: shown?.error, read: again, ...(removable ? { remove } : {}) }), [again, removable, remove, shown]);
}
