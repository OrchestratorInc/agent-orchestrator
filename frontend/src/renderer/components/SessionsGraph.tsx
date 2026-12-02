import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { WorkspaceSession } from "../types/workspace";
import { sessionForest, type SessionTreeNode } from "../lib/session-graph";
import { cn } from "../lib/utils";

type RenderCard = (session: WorkspaceSession) => ReactNode;

/** The board's graph view: each session's board card beside the session that started it. */
export function SessionsGraph({ sessions, renderSessionCard }: { sessions: WorkspaceSession[]; renderSessionCard: RenderCard }) {
	const { t } = useTranslation();
	const { roots, links } = sessionForest(sessions);
	return (
		<div className="h-full min-h-0 overflow-auto p-4" data-testid="session-graph">
			{links === 0 ? <p className="mb-3 text-xs text-muted-foreground" role="status">{t("board.graph.noLinks")}</p> : null}
			<ul aria-label={t("board.view.graph")} className="flex w-max flex-col gap-3">
				{roots.map((node) => <GraphBranch key={node.session.id} node={node} renderSessionCard={renderSessionCard} />)}
			</ul>
		</div>
	);
}

// The lines are borders on pseudo-elements. Each card is centred on its
// children, so a child's stub and its parent's stub meet the cards' middles
// whatever the cards' heights; each child draws its own piece of the trunk.
function GraphBranch({ node, renderSessionCard, child = false }: { node: SessionTreeNode; renderSessionCard: RenderCard; child?: boolean }) {
	return (
		<li
			className={cn(
				"flex items-center",
				child &&
					"relative py-1.5 ps-6 before:absolute before:start-0 before:top-1/2 before:w-6 before:border-t before:border-passive after:absolute after:start-0 after:top-0 after:bottom-0 after:border-s after:border-passive first:after:top-1/2 last:after:bottom-1/2 only:after:hidden",
			)}
		>
			<div className="w-72 shrink-0">{renderSessionCard(node.session)}</div>
			{node.children.length > 0 ? (
				<ul className="relative ps-6 before:absolute before:start-0 before:top-1/2 before:w-6 before:border-t before:border-passive">
					{node.children.map((kid) => <GraphBranch child key={kid.session.id} node={kid} renderSessionCard={renderSessionCard} />)}
				</ul>
			) : null}
		</li>
	);
}
