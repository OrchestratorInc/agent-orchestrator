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
	/** `elsewhere`: teams the caller is in from other workspaces, as the desktop lists them second. */
	| { kind: "ready"; teams: CloudTeam[]; elsewhere: CloudTeam[] };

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

/** Teams from other workspaces than `orgId`, from the caller's own list. */
export function teamsElsewhere(mine: readonly CloudTeam[], orgId: string): CloudTeam[] {
	return mine.filter((team) => team.orgId && team.orgId !== orgId);
}

/**
 * The workspace's teams and the caller's teams in other workspaces, read
 * again whenever `reload` is called (the page calls it on focus). Both settle
 * before anything shows, as on the desktop; the caller's own list failing
 * only leaves the second section out.
 */
export function useTeams(client: Pick<CloudClient, "listTeams" | "listMyTeams">, orgId: string | undefined) {
	const { state, setState, stillShown } = useKeyedRead<TeamsState>(orgId, { kind: "loading" });
	const reload = useCallback(async () => {
		if (!orgId) return;
		const mine = client.listMyTeams().then(({ teams }) => teams ?? [], (error: unknown) => (teamsReadFailure(error) === "unavailable" ? undefined : []));
		try {
			const [{ teams }, own] = await Promise.all([client.listTeams(orgId), mine]);
			if (!stillShown(orgId)) return;
			if (own === undefined) setState({ kind: "unavailable" });
			else setState({ kind: "ready", teams: teams ?? [], elsewhere: teamsElsewhere(own, orgId) });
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

/**
 * One team with its people. `apply` puts in what a change answered, so the
 * page needn't read again. An `external` team (from another workspace) is
 * read through the caller's own teams, as the desktop does.
 */
export function useTeam(client: Pick<CloudClient, "getTeam" | "getMyTeam">, orgId: string | undefined, teamId: string, external = false) {
	const key = orgId ? `${orgId}/${teamId}/${external ? "mine" : "org"}` : undefined;
	const { state, setState, stillShown } = useKeyedRead<TeamState>(key, { kind: "loading" });
	const reload = useCallback(async () => {
		if (!orgId || !key) return;
		try {
			const detail = external ? await client.getMyTeam(teamId) : await client.getTeam(orgId, teamId);
			if (stillShown(key)) setState({ kind: "ready", detail });
		} catch (error) {
			if (!stillShown(key)) return;
			const failure = teamsReadFailure(error);
			if (failure !== "failed") setState({ kind: "gone" });
			else setState((current) => (current.kind === "ready" ? current : { kind: "failed", message: cloudErrorMessage(error) }));
		}
	}, [client, external, key, orgId, setState, stillShown, teamId]);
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
