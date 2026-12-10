import { motion, useReducedMotion } from "motion/react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { CloudMark } from "./CloudMark";
import { ProjectIcon } from "./ProjectIcon";
import { SessionActivityGlyph } from "./SessionMarkerGlyph";

/**
 * The Move to cloud dialog's picture, a full-bleed band like the project
 * click notice's preview: the sidebar's own Projects list at 1:1, with the
 * session's project and the session under it, and the project row gaining
 * the Cloud mark the sidebar puts on a Cloud project. It plays once as the
 * dialog opens; Done and reduced motion show the mark in place.
 */

// An illustration keeps its own rhythm (DESIGN.md Motion): a beat to read the
// row, then the mark lands, its size on a settle curve and its fade linear.
const MARK_DELAY_S = 0.45;
const MARK_SETTLE_S = 0.5;
const MARK_FADE_S = 0.18;
const SETTLE = [0.16, 1, 0.3, 1] as const;

/** The tree's spine under this row's 16px icon (the row pads it 6px). */
const TREE_STYLE = { "--tree-x": "14px" } as CSSProperties;

export type MoveIllustrationState = "idle" | "done";

export function MoveIllustration({ title, project, seed, avatarUrl, working, state = "idle" }: {
	title: string;
	project: string;
	/** What the sidebar seeds the project's letter tile from: its path, or its id. */
	seed: string;
	avatarUrl?: string;
	working: boolean;
	state?: MoveIllustrationState;
}) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const plays = state !== "done" && !reducedMotion;

	return (
		<div
			aria-hidden="true"
			className="relative flex h-44 w-full shrink-0 select-none items-center justify-center overflow-hidden border-b border-(--color-border-settings-dialog) bg-sidebar"
			data-testid="move-illustration"
		>
			{/* The sidebar's Projects list, 256px wide like the sidebar. */}
			<div className="pointer-events-none w-64 px-2">
				<div className="flex h-9 items-center pl-1.5 pr-1 text-sm font-medium text-foreground">{t("shell.projects")}</div>
				{/* The project row (SidebarGroupHeader), active since its session is open. */}
				<div className="flex h-7 min-w-0 items-center gap-2 rounded-lg pl-1.5 pr-1 text-control text-foreground">
					<ProjectIcon avatarUrl={avatarUrl} className="size-4 shrink-0" expanded name={project} seed={seed} />
					<span className="min-w-0 truncate">{project}</span>
					<motion.span
						animate={{ opacity: 1, scale: 1 }}
						className="inline-flex shrink-0"
						data-move-cloud-mark=""
						initial={plays ? { opacity: 0, scale: 0.5 } : false}
						transition={{
							delay: MARK_DELAY_S,
							scale: { delay: MARK_DELAY_S, duration: MARK_SETTLE_S, ease: SETTLE },
							opacity: { delay: MARK_DELAY_S, duration: MARK_FADE_S, ease: "linear" },
						}}
					>
						<CloudMark className="translate-y-px" />
					</motion.span>
				</div>
				{/* The session under it, on the sidebar's tree. */}
				<div className="sidebar-tree" style={TREE_STYLE}>
					<ul className="flex flex-col pt-1 pb-1" data-slot="sidebar-menu-sub">
						<li className="sidebar-tree-item">
							<div className="flex h-8 min-w-0 items-center gap-1.5 rounded-lg pl-0.5 pr-2.5 text-sm">
								<span className="inline-flex shrink-0 items-center justify-center px-1.5">
									<SessionActivityGlyph state={working ? "working" : "read"} />
								</span>
								<span className="min-w-0 flex-1 truncate text-muted-foreground">{title}</span>
							</div>
						</li>
					</ul>
				</div>
			</div>
		</div>
	);
}
