import { useQueries } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { WorkspaceSession } from "../types/workspace";
import { sessionWorkspaceFilesQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { sessionForest, type SessionTreeNode } from "../lib/session-graph";
import { ChangeCounts } from "./ChangedFilesList";

const CARD_MIN_WIDTH = 256;
/** Added to the card of the session with the most changed lines; the others scale linearly. */
const CARD_GROWTH = 512;
const INDENT = 24;

/**
 * The board's Gantt view: one row per session, under the session that started
 * it, each card as much wider as its worktree has changed lines (added plus
 * removed). A session whose changes can't be read keeps the narrowest card.
 */
export function SessionsGantt({ sessions, renderSessionCard, hostId }: { sessions: WorkspaceSession[]; renderSessionCard: (session: WorkspaceSession) => ReactNode; hostId?: string }) {
	const { t } = useTranslation();
	const { roots, links } = sessionForest(sessions);
	const rows: { session: WorkspaceSession; depth: number }[] = [];
	const walk = (nodes: SessionTreeNode[], depth: number) => {
		for (const node of nodes) {
			rows.push({ session: node.session, depth });
			walk(node.children, depth + 1);
		}
	};
	walk(roots, 0);
	// The Files tab's own query, so it shares that cache.
	const summaries = useQueries({
		queries: rows.map(({ session }) => ({
			...sessionWorkspaceFilesQueryOptions(session.id, undefined, hostId),
			enabled: !session.cloud,
			select: (files: { summary: { additions: number; deletions: number } }) => files.summary,
		})),
	});
	const changed = summaries.map((query) => (query.data ? query.data.additions + query.data.deletions : 0));
	const most = Math.max(1, ...changed);
	return (
		<div className="h-full min-h-0 overflow-auto p-4" data-testid="session-gantt">
			{links === 0 ? <p className="mb-3 text-xs text-muted-foreground" role="status">{t("board.graph.noLinks")}</p> : null}
			<ul aria-label={t("board.view.gantt")} className="flex w-max flex-col gap-2">
				{rows.map(({ session, depth }, index) => {
					const summary = summaries[index].data;
					return (
						<li className="flex items-center gap-3" data-session-id={session.id} key={session.id} style={{ paddingInlineStart: depth * INDENT }}>
							<div className="shrink-0" style={{ width: CARD_MIN_WIDTH + (changed[index] / most) * CARD_GROWTH }}>{renderSessionCard(session)}</div>
							{summary ? <ChangeCounts additions={summary.additions} className="text-xs" deletions={summary.deletions} /> : null}
						</li>
					);
				})}
			</ul>
		</div>
	);
}
