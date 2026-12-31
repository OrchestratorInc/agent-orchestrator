import { useMemo, useState, type ReactNode } from "react";
import { parsePullRequestLink } from "../../../shared/pr/pull-request-link";
import { getPullRequestState, type DashboardSession } from "../api";
import type { ServerConfig } from "../config";
import { prLifecycle, type PRLifecycle } from "../prView";
import { PullRequestStates, type PullRequestStatesValue } from "./pullRequestState";

type Read = { state?: PRLifecycle; at: number };

const FRESH_MS = 2 * 60_000;
const reads = new Map<string, Read>();
const reading = new Set<string>();

function keyOf(url: string): string | undefined {
	const link = parsePullRequestLink(url);
	return link && `${link.repo.toLowerCase()}#${link.number}`;
}

/** The sessions' pull requests and their states as one string, so a store selector compares it by value. */
export function pullRequestStatesKey(sessions: readonly Pick<DashboardSession, "pr" | "prs">[]): string {
	return sessions
		.flatMap((session) => session.prs ?? (session.pr ? [session.pr] : []))
		.flatMap((pr) => {
			const key = keyOf(pr.url);
			return key ? [`${key} ${prLifecycle(pr)}`] : [];
		})
		.join("\n");
}

function worthReading(key: string): boolean {
	const read = reads.get(key);
	return !reading.has(key) && (!read || (read.state !== "merged" && Date.now() - read.at > FRESH_MS));
}

/**
 * The states of the pull requests a chat links to: the board's own first, and any
 * other is asked for once through `config`'s machine. One it cannot read stays unknown.
 */
export function PullRequestStatesProvider({ statesKey, config, children }: { statesKey: string; config: ServerConfig | null; children: ReactNode }) {
	const [version, setVersion] = useState(0);
	const states = useMemo<PullRequestStatesValue>(() => {
		const known = new Map(statesKey.split("\n").map((line) => line.split(" ") as [string, PRLifecycle]));
		return {
			of: (url) => {
				const key = keyOf(url);
				return key ? known.get(key) ?? reads.get(key)?.state : undefined;
			},
			want: (url) => {
				const key = keyOf(url);
				if (!config || !key || known.has(key) || !worthReading(key)) return;
				reading.add(key);
				void getPullRequestState(config, url)
					.then((state) => reads.set(key, { state, at: Date.now() }), () => reads.set(key, { state: reads.get(key)?.state, at: Date.now() }))
					.finally(() => {
						reading.delete(key);
						setVersion((now) => now + 1);
					});
			},
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- version changes whenever a read lands in `reads`
	}, [config, statesKey, version]);
	return <PullRequestStates.Provider value={states}>{children}</PullRequestStates.Provider>;
}
