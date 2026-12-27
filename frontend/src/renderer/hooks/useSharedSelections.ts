import { useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { SharedSelections } from "../components/SharedArtifactSelection";
import type { CloudCpArtifactSelection } from "../lib/cloud-cp";
import { personColor, sharedPeople, type SharedPerson } from "../lib/person-color";
import { useCloudCp } from "./useCloudCp";
import { useCloudSessionLive } from "./useCloudSessionLive";

const NOBODY: readonly SharedPerson[] = [];

/** Who else is in a shared Cloud session, for its desktop and artifacts; `selections` is null while there is nobody. */
export function useSharedSelections(orgId: string | undefined, sessionId: string | undefined, enabled: boolean): { people: readonly SharedPerson[]; selections: SharedSelections | null } {
	const { t } = useTranslation();
	const live = useCloudSessionLive(orgId, sessionId, enabled);
	const { client } = useCloudCp(enabled);
	const collaboration = live?.collaboration;
	const someone = t("chat.shared.someone");
	const people = useMemo(() => collaboration && live ? sharedPeople(live, live.you, someone) : NOBODY, [collaboration, live, someone]);
	const own = personColor(collaboration?.people.find((person) => person.userId === live?.you)?.color);
	// One at a time, so the clear of a file just left never lands after the selection in the next one.
	const published = useRef<Promise<void>>(Promise.resolve());
	const publish = useCallback((selection: CloudCpArtifactSelection | undefined) => {
		if (orgId && sessionId) published.current = published.current.then(() => client.publishSessionSelection(orgId, sessionId, selection)).catch(() => undefined);
	}, [client, orgId, sessionId]);
	const shared = people.length > 0;
	return { people, selections: useMemo(() => shared ? { people, own, publish } : null, [own, people, publish, shared]) };
}
