import { useCallback, useEffect, useRef, useState } from "react";
import { teamsMissingFromCloud } from "../../../shared/teams/team-rules";
import type { CloudClient } from "./client";
import { CloudError, cloudErrorMessage } from "./errors";
import type { CloudTeam, CloudTeamDetail } from "./types";

export type TeamsState =
	| { kind: "loading" }
	/** A control plane from before teams: nothing to show, and nothing wrong. */
	| { kind: "unavailable" }
	| { kind: "failed"; message: string }
	| { kind: "ready"; teams: CloudTeam[] };

export type TeamState =
	| { kind: "loading" }
	/** Deleted, here or elsewhere, or never this caller's to see. */
	| { kind: "gone" }
	| { kind: "failed"; message: string }
	| { kind: "ready"; detail: CloudTeamDetail };

/** What a read's failure means for a page: missing routes, a missing team, or an error to show. */
export function teamsReadFailure(error: unknown): "unavailable" | "gone" | "failed" {
	if (error instanceof CloudError && teamsMissingFromCloud(error)) return "unavailable";
	if (error instanceof CloudError && error.status === 404) return "gone";
	return "failed";
}

/**
 * Keeps the last answer for one key (an organization, a team) while the next
 * read is out, and drops an answer that comes back for a key no longer shown.
 */
function useKeyedRead<T>(key: string | undefined, initial: T) {
	const [state, setState] = useState<T>(initial);
	const start = useRef(initial);
	const shown = useRef(key);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);
	useEffect(() => {
		if (shown.current === key) return;
		shown.current = key;
		setState(start.current);
	}, [key]);
	const stillShown = useCallback((asked: string | undefined) => mounted.current && shown.current === asked, []);
	return { state, setState, stillShown };
}

/** The workspace's teams, read again whenever `reload` is called (the page calls it on focus). */
export function useTeams(client: Pick<CloudClient, "listTeams">, orgId: string | undefined) {
	const { state, setState, stillShown } = useKeyedRead<TeamsState>(orgId, { kind: "loading" });
	const reload = useCallback(async () => {
		if (!orgId) return;
		try {
			const { teams } = await client.listTeams(orgId);
			if (stillShown(orgId)) setState({ kind: "ready", teams: teams ?? [] });
		} catch (error) {
			if (!stillShown(orgId)) return;
			const failure = teamsReadFailure(error);
			if (failure === "unavailable") setState({ kind: "unavailable" });
			// A failed refresh keeps the list already shown.
			else setState((current) => (current.kind === "ready" ? current : { kind: "failed", message: cloudErrorMessage(error) }));
		}
	}, [client, orgId, setState, stillShown]);
	const retry = useCallback(() => {
		setState({ kind: "loading" });
		void reload();
	}, [reload, setState]);
	return { state, reload, retry };
}

/** One team with its people. `apply` puts in what a change answered, so the page needn't read again. */
export function useTeam(client: Pick<CloudClient, "getTeam">, orgId: string | undefined, teamId: string) {
	const key = orgId ? `${orgId}/${teamId}` : undefined;
	const { state, setState, stillShown } = useKeyedRead<TeamState>(key, { kind: "loading" });
	const reload = useCallback(async () => {
		if (!orgId || !key) return;
		try {
			const detail = await client.getTeam(orgId, teamId);
			if (stillShown(key)) setState({ kind: "ready", detail });
		} catch (error) {
			if (!stillShown(key)) return;
			const failure = teamsReadFailure(error);
			if (failure !== "failed") setState({ kind: "gone" });
			else setState((current) => (current.kind === "ready" ? current : { kind: "failed", message: cloudErrorMessage(error) }));
		}
	}, [client, key, orgId, setState, stillShown, teamId]);
	const apply = useCallback((update: (detail: CloudTeamDetail) => CloudTeamDetail) => {
		setState((current) => (current.kind === "ready" ? { kind: "ready", detail: update(current.detail) } : current));
	}, [setState]);
	const retry = useCallback(() => {
		setState({ kind: "loading" });
		void reload();
	}, [reload, setState]);
	return { state, reload, retry, apply };
}

/** A change's answer folded into the page: Cloud's whole team when it sent one, else the page's own edit. */
export function withTeamAnswer(current: CloudTeamDetail, answer: CloudTeamDetail | undefined): CloudTeamDetail {
	if (!answer?.team) return current;
	return { ...current, ...answer, team: { ...current.team, ...answer.team }, members: answer.members ?? current.members };
}

/** The team once a member is gone. */
export function withoutMember(detail: CloudTeamDetail, memberId: string): CloudTeamDetail {
	const members = (detail.members ?? []).filter((member) => member.id !== memberId);
	const removed = members.length !== (detail.members ?? []).length;
	return { ...detail, members, team: { ...detail.team, memberCount: removed ? Math.max(0, detail.team.memberCount - 1) : detail.team.memberCount } };
}
