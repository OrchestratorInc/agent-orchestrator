import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/utils";
import { CloudMark } from "./CloudMark";
import { ProjectIcon } from "./ProjectIcon";
import { SessionActivityGlyph } from "./SessionMarkerGlyph";
import { PlaceBadge } from "./WorkerPlace";

/**
 * The Move to cloud dialog's picture, a full-bleed band like the project
 * click notice's preview: the sidebar's own Projects list at 1:1. The session
 * sits under its project; a second entry for the project opens below it with
 * the Cloud mark, and the session moves over to it. It plays once as the
 * dialog opens; Done and reduced motion show the session already moved. A
 * session that stays with its orchestrator keeps its row, which gets the label
 * the sidebar gives it.
 */

// An illustration keeps its own rhythm (DESIGN.md Motion): a beat to read the
// list, the Cloud project opens in, a beat, then the session moves across.
const CLOUD_IN_MS = 450;
const MOVE_MS = 1250;
const OPEN_S = 0.4;
const FADE_S = 0.18;
const MOVE_S = 0.55;
const SETTLE = [0.16, 1, 0.3, 1] as const;

/** The tree's spine under a project row's 16px icon (the row pads it 6px). */
const TREE_STYLE = { "--tree-x": "14px" } as CSSProperties;

type Phase = "local" | "cloud" | "moved";

export type MoveIllustrationState = "idle" | "done";

export function MoveIllustration({ title, project, seed, avatarUrl, working, together = false, state = "idle" }: {
	title: string;
	project: string;
	/** What the sidebar seeds the project's letter tile from: its path, or its id. */
	seed: string;
	avatarUrl?: string;
	working: boolean;
	/** One orchestrator in several places: the session stays in its list, and gets the Cloud label. */
	together?: boolean;
	state?: MoveIllustrationState;
}) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const plays = state !== "done" && !reducedMotion;
	const [phase, setPhase] = useState<Phase>(plays ? "local" : "moved");

	useEffect(() => {
		if (!plays) {
			setPhase("moved");
			return;
		}
		const cloudIn = window.setTimeout(() => setPhase("cloud"), CLOUD_IN_MS);
		const move = window.setTimeout(() => setPhase("moved"), MOVE_MS);
		return () => {
			window.clearTimeout(cloudIn);
			window.clearTimeout(move);
		};
	}, [plays]);

	const moved = phase === "moved";
	const session = (
		<SessionTree>
			<motion.li
				className="sidebar-tree-item"
				layoutId="move-illustration-session"
				transition={{ duration: plays ? MOVE_S : 0, ease: SETTLE }}
			>
				<div className="flex h-8 min-w-0 items-center gap-1.5 rounded-lg pl-0.5 pr-2.5 text-sm">
					<span className="inline-flex shrink-0 items-center justify-center px-1.5">
						<SessionActivityGlyph state={working ? "working" : "read"} />
					</span>
					<span className={cn("min-w-0 truncate text-muted-foreground", !together && "flex-1")}>{title}</span>
					{together && moved ? (
						<motion.span animate={{ opacity: 1 }} className="inline-flex shrink-0" initial={plays ? { opacity: 0 } : false} transition={{ duration: plays ? OPEN_S : 0, ease: SETTLE }}>
							<PlaceBadge name={t("shell.cloudProjectBadge")} />
						</motion.span>
					) : null}
				</div>
			</motion.li>
		</SessionTree>
	);

	return (
		<div
			aria-hidden="true"
			className="relative flex h-44 w-full shrink-0 select-none items-center justify-center overflow-hidden border-b border-(--color-border-settings-dialog) bg-sidebar"
			data-testid="move-illustration"
		>
			{/* The sidebar's Projects list, 256px wide like the sidebar. */}
			<LayoutGroup>
				<div className="pointer-events-none w-64 px-2">
					<div className="flex h-9 items-center pl-1.5 pr-1 text-sm font-medium text-foreground">{t(together ? "shell.orchestrators" : "shell.projects")}</div>
					{/* The project's entry on this computer; active until the session leaves it. */}
					<ProjectRow active={together || !moved} avatarUrl={avatarUrl} project={project} seed={seed} />
					{moved && !together ? null : session}
					{/* The new Cloud entry for the same project, opening in below it. */}
					{phase === "local" || together ? null : (
						<motion.div
							animate={{ height: "auto", opacity: 1 }}
							className="overflow-hidden"
							data-move-cloud-project=""
							initial={plays ? { height: 0, opacity: 0 } : false}
							layout="position"
							transition={{
								duration: plays ? OPEN_S : 0,
								ease: SETTLE,
								opacity: { duration: plays ? FADE_S : 0, ease: "linear" },
								// It slides up as the session slides down, on the session's timing.
								layout: { duration: plays ? MOVE_S : 0, ease: SETTLE },
							}}
						>
							<ProjectRow active={moved} avatarUrl={avatarUrl} cloud project={project} seed={seed} />
						</motion.div>
					)}
					{moved && !together ? session : null}
				</div>
			</LayoutGroup>
		</div>
	);
}

/** A project row (SidebarGroupHeader): foreground when its session is open. */
function ProjectRow({ project, seed, avatarUrl, active, cloud = false }: {
	project: string;
	seed: string;
	avatarUrl?: string;
	active: boolean;
	cloud?: boolean;
}) {
	return (
		<div
			className={cn(
				"flex h-7 min-w-0 items-center gap-2 rounded-lg pl-1.5 pr-1 text-control",
				active ? "text-foreground" : "text-muted-foreground",
			)}
		>
			{/* Closed, as the sidebar draws a project row's icon (a folder with avatars off). */}
			<ProjectIcon avatarUrl={avatarUrl} className="size-4 shrink-0" expanded={false} name={project} seed={seed} />
			<span className="min-w-0 truncate">{project}</span>
			{cloud ? <CloudMark className="translate-y-px" /> : null}
		</div>
	);
}

/** The sidebar's session tree under a project row. */
function SessionTree({ children }: { children: ReactNode }) {
	return (
		<div className="sidebar-tree" style={TREE_STYLE}>
			<ul className="flex flex-col pt-1 pb-1" data-slot="sidebar-menu-sub">
				{children}
			</ul>
		</div>
	);
}
