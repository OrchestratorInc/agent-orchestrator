import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { WorkspaceSession } from "../types/workspace";
import { layoutSessionGraph } from "../lib/session-graph";
import { getSessionRowIndicator } from "../lib/session-presentation";
import { isArchivedSession } from "../lib/standalone-archive";
import { cn } from "../lib/utils";
import { SessionStatusDot } from "./Sidebar";
import { Pressable } from "./ui/pressable";

const NODE_W = 240;
const NODE_H = 32;
const COL_GAP = 48;
const ROW_GAP = 8;
const nodeX = (depth: number) => depth * (NODE_W + COL_GAP);
const nodeY = (row: number) => row * (NODE_H + ROW_GAP);

/** The board's graph view: each session to the right of the session that started it. */
export function SessionsGraph({ sessions, onOpen }: { sessions: WorkspaceSession[]; onOpen: (session: WorkspaceSession) => void }) {
	const { t } = useTranslation();
	const layout = useMemo(() => layoutSessionGraph(sessions), [sessions]);
	const nodeById = new Map(layout.nodes.map((node) => [node.session.id, node]));
	const width = Math.max(0, nodeX(layout.columns) - COL_GAP);
	const height = Math.max(0, nodeY(layout.rows) - ROW_GAP);
	return (
		<div className="h-full min-h-0 overflow-auto p-4" data-testid="session-graph">
			{layout.edges === 0 ? <p className="mb-3 text-xs text-muted-foreground" role="status">{t("board.graph.noLinks")}</p> : null}
			<div aria-label={t("board.view.graph")} className="relative" role="group" style={{ width, height }}>
				<svg aria-hidden="true" className="pointer-events-none absolute inset-0" height={height} width={width}>
					{layout.nodes.map((node) => {
						const parent = node.parentId ? nodeById.get(node.parentId) : undefined;
						if (!parent) return null;
						const x1 = nodeX(parent.depth) + NODE_W;
						const y1 = nodeY(parent.row) + NODE_H / 2;
						const x2 = nodeX(node.depth);
						const y2 = nodeY(node.row) + NODE_H / 2;
						const mid = (x1 + x2) / 2;
						return <path className="fill-none stroke-passive" d={`M${x1} ${y1}C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`} key={node.session.id} />;
					})}
				</svg>
				{layout.nodes.map(({ session, depth, row }) => {
					const ended = isArchivedSession(session);
					return (
						<Pressable
							className={cn(
								"absolute flex items-center rounded-lg border border-border bg-surface pe-2.5 text-control hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-ring",
								ended && "text-muted-foreground",
							)}
							data-session-id={session.id}
							key={session.id}
							onClick={() => onOpen(session)}
							style={{ left: nodeX(depth), top: nodeY(row), width: NODE_W, height: NODE_H }}
						>
							<SessionStatusDot indicator={getSessionRowIndicator(session)} session={session} />
							<span className="min-w-0 flex-1 truncate font-medium">{session.title}</span>
							{ended ? <span className="ms-2 shrink-0 text-xs text-passive">{t("status.terminated")}</span> : null}
						</Pressable>
					);
				})}
			</div>
		</div>
	);
}
