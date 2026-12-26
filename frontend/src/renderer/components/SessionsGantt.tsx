import type { CSSProperties, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { WorkspaceSession } from "../types/workspace";
import { blockerGraph, blockerRows } from "../lib/session-graph";
import { cn } from "../lib/utils";
import { ChangeCounts } from "./ChangedFilesList";

const CARD_MIN_WIDTH = 256;
/** Added to the card of the session with the most changed lines; the others scale linearly. */
const CARD_GROWTH = 512;
const INDENT = 24;

/**
 * A session's size: the lines its PRs add and remove, from the sizes the
 * daemon's PR poller stores, so nothing is diffed or fetched per card. A
 * closed, unmerged PR is abandoned work and does not count.
 */
function sessionSize(session: WorkspaceSession): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;
	for (const pr of session.prs) {
		if (pr.state === "closed") continue;
		additions += pr.additions ?? 0;
		deletions += pr.deletions ?? 0;
	}
	return { additions, deletions };
}

/**
 * The board's Gantt view: one row per session, the sessions holding others up
 * first and each session one level under the nearest session whose PR it
 * waits on, naming any other it waits on too. Each card is as much wider as
 * its PRs change more lines; a session without a PR keeps the narrowest card.
 * A search passes its matches as `sessions` and every session as `context`:
 * the blockers that keep a match in its group are dimmed.
 */
export function SessionsGantt({ sessions, context = sessions, renderSessionCard }: { sessions: WorkspaceSession[]; context?: WorkspaceSession[]; renderSessionCard: (session: WorkspaceSession) => ReactNode }) {
	const { t } = useTranslation();
	const graph = blockerGraph(sessions, context);
	const listed = new Set(sessions.map((session) => session.id));
	const rows = blockerRows(graph).map((row) => ({ ...row, size: sessionSize(row.session) }));
	const most = Math.max(1, ...rows.map(({ size }) => size.additions + size.deletions));
	return (
		<div className="h-full min-h-0 overflow-auto p-4" data-testid="session-gantt">
			{graph.edges.length === 0 && context === sessions ? <p className="mb-3 text-xs text-muted-foreground" role="status">{t("board.graph.noLinks")}</p> : null}
			<ul aria-label={t("board.view.gantt")} className="flex w-max flex-col gap-2">
				{rows.map(({ session, depth, size, alsoWaitsOn }) => (
					<li className="flex items-center gap-3 ps-(--gantt-indent)" data-session-id={session.id} key={session.id} style={{ "--gantt-indent": `${depth * INDENT}px` } as CSSProperties}>
						<div
							className={cn("w-(--gantt-card-width) shrink-0", !listed.has(session.id) && "opacity-60")}
							data-search-context={listed.has(session.id) ? undefined : ""}
							style={{ "--gantt-card-width": `${CARD_MIN_WIDTH + ((size.additions + size.deletions) / most) * CARD_GROWTH}px` } as CSSProperties}
						>
							{renderSessionCard(session)}
						</div>
						<div className="flex min-w-0 flex-col gap-1">
							<ChangeCounts additions={size.additions} className="text-xs" deletions={size.deletions} />
							{alsoWaitsOn.length > 0 ? (
								<p className="max-w-64 truncate text-caption text-muted-foreground" data-testid="gantt-also-waits-on">
									{t("board.gantt.alsoWaitsOn", { names: alsoWaitsOn.map((other) => other.title).join(", ") })}
								</p>
							) : null}
						</div>
					</li>
				))}
			</ul>
		</div>
	);
}
