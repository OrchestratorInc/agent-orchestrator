import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { WorkspaceSession } from "../types/workspace";
import { sessionForest, type SessionTreeNode } from "../lib/session-graph";
import { cn } from "../lib/utils";

type RenderCard = (session: WorkspaceSession) => ReactNode;

/** The board's graph view: each session's board card above the sessions it started. */
export function SessionsGraph({ sessions, renderSessionCard }: { sessions: WorkspaceSession[]; renderSessionCard: RenderCard }) {
	const { t } = useTranslation();
	const { roots, links } = sessionForest(sessions);
	return (
		<div className="h-full min-h-0 overflow-auto p-4" data-testid="session-graph">
			{links === 0 ? <p className="mb-3 text-xs text-muted-foreground" role="status">{t("board.graph.noLinks")}</p> : null}
			<ul aria-label={t("board.view.graph")} className="flex flex-wrap items-start gap-8">
				{roots.map((node) => <GraphBranch key={node.session.id} node={node} renderSessionCard={renderSessionCard} />)}
			</ul>
		</div>
	);
}

// Top down, as an org chart. The lines are borders on pseudo-elements: the
// children's list draws the stem down from its parent, and each child draws
// its half of the bar across their tops plus its own drop to its card. Each
// card is centred over its children, so the stem meets the bar whatever the
// cards' heights.
function GraphBranch({ node, renderSessionCard, child = false }: { node: SessionTreeNode; renderSessionCard: RenderCard; child?: boolean }) {
	return (
		<li
			className={cn(
				"flex flex-col items-center",
				child &&
					"relative px-2 pt-6 before:absolute before:top-0 before:right-1/2 before:h-6 before:w-1/2 before:border-t before:border-passive after:absolute after:top-0 after:left-1/2 after:h-6 after:w-1/2 after:border-s after:border-t after:border-passive first:before:border-t-0 last:after:border-t-0",
			)}
		>
			<div className="w-72 shrink-0">{renderSessionCard(node.session)}</div>
			{node.children.length > 0 ? (
				<ul className="relative flex items-start pt-6 before:absolute before:top-0 before:left-1/2 before:h-6 before:border-s before:border-passive">
					{node.children.map((kid) => <GraphBranch child key={kid.session.id} node={kid} renderSessionCard={renderSessionCard} />)}
				</ul>
			) : null}
		</li>
	);
}
