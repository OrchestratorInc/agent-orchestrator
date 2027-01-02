import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useReadDraft, useSharedDraft, type SharedDraftState } from "../../hooks/useSharedDraft";
import type { CloudCpClient, CloudCpCollaboration, CloudCpSessionDraft, CloudCpSessionLive, CloudCpWriteRequest } from "../../lib/cloud-cp";
import { sharedPeople, type SharedPerson } from "../../lib/person-color";

type SharedClient = Pick<CloudCpClient, "publishSessionDraft" | "readSessionDraft" | "askToWrite" | "decideWriteRequest">;

export interface SharedComposer {
	/** Set in a session people write in together; the last one known while its live stream reconnects. */
	collaboration?: CloudCpCollaboration;
	/** Everyone else here now. */
	people: SharedPerson[];
	draft: SharedDraftState;
	lookingAt?: SharedPerson;
	lookAt: (userId: string | undefined) => void;
	readDraft?: CloudCpSessionDraft;
	asking: boolean;
	askToWrite: () => void;
	decidingId?: string;
	decide: (request: CloudCpWriteRequest, decision: "approve" | "decline") => void;
	error?: string;
}

/** This person's part in a shared session where everyone writes in their own box. */
export function useSharedComposer({ client, orgId, sessionId, live, canWrite }: {
	client: SharedClient;
	orgId: string | undefined;
	sessionId: string;
	live: CloudCpSessionLive | undefined;
	canWrite: boolean;
}): SharedComposer {
	const { t } = useTranslation();
	const [known, setKnown] = useState<{ sessionId: string; collaboration?: CloudCpCollaboration }>({ sessionId });
	const people = useMemo(() => sharedPeople(live, t("chat.shared.someone")), [live, t]);
	const current = known.sessionId === sessionId ? known : undefined;
	const collaboration = live ? live.collaboration : current?.collaboration;
	useEffect(() => setKnown({ sessionId, collaboration }), [collaboration, sessionId]);

	const draft = useSharedDraft({ client, orgId, sessionId, active: Boolean(collaboration) && canWrite && people.length > 0 });
	const [looking, setLooking] = useState<{ sessionId: string; userId: string }>();
	const lookingAt = canWrite && collaboration && looking?.sessionId === sessionId ? people.find((person) => person.userId === looking.userId) : undefined;
	useEffect(() => {
		if (!lookingAt) setLooking(undefined);
	}, [lookingAt]);
	const readDraft = useReadDraft({ client, orgId, sessionId, userId: lookingAt?.userId });
	const lookAt = useCallback((userId: string | undefined) => setLooking(userId ? { sessionId, userId } : undefined), [sessionId]);

	const [asking, setAsking] = useState(false);
	const [decidingId, setDecidingId] = useState<string>();
	const [failure, setFailure] = useState<{ sessionId: string; message: string }>();
	const attempt = async (call: () => Promise<unknown>) => {
		setFailure(undefined);
		try {
			await call();
		} catch (error) {
			setFailure({ sessionId, message: error instanceof Error ? error.message : String(error) });
		}
	};
	return {
		collaboration, people, draft, lookingAt, lookAt, readDraft, asking, decidingId,
		askToWrite: () => {
			if (!orgId || asking) return;
			setAsking(true);
			void attempt(() => client.askToWrite(orgId, sessionId)).finally(() => setAsking(false));
		},
		decide: (request, decision) => {
			if (!orgId || decidingId) return;
			setDecidingId(request.id);
			void attempt(() => client.decideWriteRequest(orgId, request.id, decision)).finally(() => setDecidingId(undefined));
		},
		error: failure?.sessionId === sessionId ? failure.message : undefined,
	};
}
