import { useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { SharedSelections } from "../components/SharedArtifactSelection";
import type { CloudCpArtifactSelection } from "../lib/cloud-cp";
import { personColor, sharedPeople, type SharedPerson } from "../lib/person-color";
import { useCloudCp } from "./useCloudCp";
import { useCloudSessionLive } from "./useCloudSessionLive";

const NOBODY: readonly SharedPerson[] = [];
/** At most how often a selection is shared while it changes: each one wakes everyone in the session. */
const SELECTION_PUBLISH_MS = 1_000;

/** Who else is in a shared Cloud session, for its desktop and artifacts; `selections` is null while there is nobody. */
export function useSharedSelections(orgId: string | undefined, sessionId: string | undefined, enabled: boolean): { people: readonly SharedPerson[]; selections: SharedSelections | null } {
	const { t } = useTranslation();
	const live = useCloudSessionLive(orgId, sessionId, enabled);
	const { client } = useCloudCp(enabled);
	const collaboration = live?.collaboration;
	const someone = t("chat.shared.someone");
	const people = useMemo(() => collaboration && live ? sharedPeople(live, live.you, someone) : NOBODY, [collaboration, live, someone]);
	const own = personColor(collaboration?.people.find((person) => person.userId === live?.you)?.color);
	// One at a time and only the newest waits, so a clear is neither overtaken nor held up by old selections.
	const waiting = useRef(new Map<string, () => Promise<void>>());
	const sending = useRef(false);
	const publish = useCallback((selection: CloudCpArtifactSelection | undefined) => {
		if (!orgId || !sessionId) return;
		waiting.current.set(sessionId, () => client.publishSessionSelection(orgId, sessionId, selection));
		if (sending.current) return;
		sending.current = true;
		void (async () => {
			for (let [next] = waiting.current; next; [next] = waiting.current) {
				waiting.current.delete(next[0]);
				await next[1]().catch(() => undefined);
				await new Promise((resolve) => setTimeout(resolve, SELECTION_PUBLISH_MS));
			}
			sending.current = false;
		})();
	}, [client, orgId, sessionId]);
	const shared = people.length > 0;
	return { people, selections: useMemo(() => shared ? { people, own, publish } : null, [own, people, publish, shared]) };
}
