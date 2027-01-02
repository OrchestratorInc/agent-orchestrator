/**
 * The subagents a turn launched, drawn as one team.
 *
 * Each launch used to vanish and leave its child's commands strewn through the
 * parent's turn. Here every child gets one row in a shared list: who it is, what it
 * is doing right now, how long it has been at it, and whether it finished. A row
 * opens that child's own conversation in the Subagents panel, or inline where the
 * chat has no panel, so the parent's turn reads as message, team, message instead of
 * as a log of other agents' calls.
 *
 * Motion only marks a change of state: a new child fades into the list, the status
 * glyph swaps when a child finishes, the live line crossfades when the child moves on.
 * Reduced motion turns all of it into immediate state changes.
 */

import { createContext, Fragment, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ChevronRight, Square } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { listedSessions } from "../../lib/listed-session";
import { markSessionLinks } from "../../lib/session-links";
import { cn } from "../../lib/utils";
import { AgentAvatar } from "../AgentAvatar";
import { SubagentSourceContext } from "../../hooks/subagent-source";
import { useTruncatedText } from "../../hooks/useTruncatedText";
import { useChatLinkWorkspaces } from "./ChatMarkdown";
import { COMPOSER_CHIP_LINK_CLASS } from "./ComposerChip";
import { ActivityTransition, ChatHostId, ResponseSpinner } from "./ChatTimelineItems";
import { STARTED_AGENT_MARK_CLASS, STARTED_AGENT_NAME_CLASS, StartedAgentsBubble } from "./StartedAgentsBubble";
import { SubagentTranscript } from "./SubagentTranscript";
import {
	isUnfinished,
	latestSubagentLine,
	launchedSession,
	readSubagent,
	sessionChildTranscript,
	type Subagent,
	type SubagentLine,
	type SubagentState,
} from "./subagent-team";
import type { ConversationActivity } from "../../types/conversation";
import { EASE_OUT, MOTION_S } from "@/lib/motion";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

/** At most this many avatars stack in the header; the count says the rest. */
const STACKED_AVATARS = 3;
/**
 * Claude's default agent type. It says nothing a reader can act on, so a row names
 * only a specialized type, such as `Explore`, `Plan` or a project's own agent.
 */
const DEFAULT_AGENT_TYPE = "general-purpose";

/**
 * Opens a child, by its launch id, in the chat's Subagents panel. Unset where the chat
 * has no panel; rows there open inline instead.
 */
export const OpenSubagentContext = createContext<((launchId: string) => void) | undefined>(undefined);

/**
 * The subagents a turn launched, in a bubbles chat (a bot's): the bot says it in
 * a reply bubble, "I started a subagent: A." Where the chat has a Subagents
 * panel, a name opens that child there.
 */
export function SubagentsBubble({ launches, harness, onOpen }: {
	launches: ConversationActivity[];
	/** Whose agents these are, for the mark. */
	harness?: string;
	onOpen?: (launchId: string) => void;
}) {
	const { t } = useTranslation();
	const names = useMemo(
		() => launches.map((launch) => (
			<StartedSubagentChip
				key={launch.id}
				title={readSubagent(launch, [], false).title}
				provider={harness ?? "claude-code"}
				onOpen={onOpen && (() => onOpen(launch.id))}
			/>
		)),
		[launches, harness, onOpen],
	);
	return <StartedAgentsBubble data-testid="subagent-team" createdAt={launches[0]?.createdAt} names={names} sentence={(list) => t("bots.chat.startedSubagents", { count: launches.length, list })} />;
}

function StartedSubagentChip({ title, provider, onOpen }: { title: string; provider: string; onOpen?: () => void }) {
	const { ref, isTruncated } = useTruncatedText<HTMLSpanElement>(title);
	const face = (
		<>
			<AgentAvatar decorative provider={provider} className={STARTED_AGENT_MARK_CLASS} />
			<span ref={ref} className="min-w-0 truncate">{title}</span>
		</>
	);
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				{onOpen
					? <Pressable className={cn(STARTED_AGENT_NAME_CLASS, COMPOSER_CHIP_LINK_CLASS)} onClick={onOpen}>{face}</Pressable>
					: <span className={STARTED_AGENT_NAME_CLASS}>{face}</span>}
			</TooltipTrigger>
			{isTruncated ? <TooltipContent className="max-w-80">{title}</TooltipContent> : null}
		</Tooltip>
	);
}

export function SubagentTeam({
	launches,
	steps,
	live,
	stopped = false,
	harness,
	disclosureKey,
	disclosureOverrides,
	onDisclosureChange,
}: {
	launches: ConversationActivity[];
	steps: ReadonlyMap<string, ConversationActivity[]>;
	/** The launches whose child can still be working: a turn holding it is still running. */
	live: ReadonlySet<string>;
	/** The controller has really stopped, so no child is still working. */
	stopped?: boolean;
	/** Whose agents these are, for the avatar. */
	harness?: string;
	disclosureKey?: string;
	disclosureOverrides?: Readonly<Record<string, boolean>>;
	onDisclosureChange?: (key: string, open: boolean) => void;
}) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const openSubagent = useContext(OpenSubagentContext);
	const agents = useMemo(
		() => launches.map((launch) => readSubagent(launch, steps.get(launch.id) ?? [], live.has(launch.id), stopped)),
		[launches, steps, live, stopped],
	);
	const now = useNow(agents.some(isUnfinished));
	const [localOpen, setLocalOpen] = useState<Record<string, boolean>>({});
	// The caller's overrides survive the row scrolling out of a virtualized timeline;
	// without them the choices live here.
	const shared = Boolean(onDisclosureChange && disclosureOverrides);
	const isOpen = (key: string, fallback: boolean) =>
		(shared ? disclosureOverrides! : localOpen)[key] ?? fallback;
	const setOpen = (key: string, open: boolean) => {
		if (shared) onDisclosureChange!(key, open);
		else setLocalOpen((current) => ({ ...current, [key]: open }));
	};
	const teamKey = disclosureKey ?? "subagents";
	// The list starts closed, working or finished; the header opens it.
	const open = isOpen(teamKey, false);
	const counts = countStates(agents);

	return (
		<motion.div
			data-testid="subagent-team"
			initial={reducedMotion ? false : { opacity: 0, y: 4 }}
			animate={{ opacity: 1, y: 0 }}
			transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
			className="flex min-w-0 flex-col"
		>
			<Pressable
				type="button"
				onClick={() => setOpen(teamKey, !open)}
				aria-expanded={open}
				// The thread under an opened team starts at its first mark (18px wide).
				data-thread-parent={open ? "" : undefined}
				// One line: the count, the states beside it, then the chevron right after them,
				// the way "Worked for" carries its own.
				// The chat draws no focus rings (styles.css), so keyboard focus is the rows' fill.
				className="activity-summary-button group/run flex w-full min-w-0 select-none items-center gap-2 py-0.5 text-left outline-none focus-visible:rounded-md focus-visible:bg-interactive-hover [--thread-drop:12px] [--thread-x:9px]"
			>
				{/* Overlapping bare marks, each bitten where the next sits, so two agents read as
				    two marks. A mask, not a halo: the chat's canvas is clear over the window
				    material, so no fill colour would match it. */}
				<span aria-hidden="true" className="flex shrink-0 items-center -space-x-1">
					{agents.slice(0, STACKED_AVATARS).map((agent, index, stacked) => (
						<AgentAvatar
							key={agent.launch.id}
							decorative
							provider={agent.harness ?? harness ?? "claude-code"}
							// The next mark's centre is 23px in (18px less the 4px overlap, plus 9px); 1px more is the gap.
							className={index < stacked.length - 1 ? "[mask-image:radial-gradient(circle_at_23px_50%,transparent_10px,#000_10.5px)]" : undefined}
						/>
					))}
				</span>
				<span className="flex min-w-0 items-baseline gap-2">
					<span className="shrink-0 text-xs font-medium text-foreground group-hover/run:text-foreground">
						{t("chat.subagent.count", { count: agents.length })}
					</span>
					<TeamSummary counts={counts} />
				</span>
				<ChevronRight
					aria-hidden="true"
					className={cn(
						"size-icon-xs shrink-0 text-passive transition-transform group-hover/run:text-muted-foreground",
						open && "rotate-90",
					)}
				/>
			</Pressable>

			<AnimatePresence initial={false}>
				{open ? (
					<motion.div
						key="team"
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
						className="overflow-hidden"
					>
						{/* Plain rows on the chat's canvas, working or finished: only the spinner and the
						    live line tell a working child apart, so nothing changes shape as it ends. */}
						{/* Threaded from the team's mark into each agent's, like a run's steps
						    (`chat-tree` is that rail in Interface v2). */}
						<ul className="subagent-thread chat-tree mt-1 flex min-w-0 flex-col [--thread-lead:0.25rem]">
							<AnimatePresence initial={false}>
								{agents.map((agent) => {
									const agentKey = `${teamKey}:agent:${agent.launch.id}`;
									return (
										<motion.li
											key={agent.launch.id}
											initial={reducedMotion ? false : { opacity: 0, y: 4 }}
											animate={{ opacity: 1, y: 0 }}
											exit={{ opacity: 0 }}
											transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
											className="min-w-0"
										>
											{openSubagent ? (
												<SubagentRowButton
													agent={agent}
													harness={harness}
													now={now}
													onClick={() => openSubagent(agent.launch.id)}
												/>
											) : (
												<InlineSubagentRow
													agent={agent}
													harness={harness}
													now={now}
													open={isOpen(agentKey, false)}
													onOpenChange={(next) => setOpen(agentKey, next)}
													disclosureKey={agentKey}
													disclosureOverrides={disclosureOverrides}
													onDisclosureChange={onDisclosureChange}
												/>
											)}
										</motion.li>
									);
								})}
							</AnimatePresence>
						</ul>
					</motion.div>
				) : null}
			</AnimatePresence>
		</motion.div>
	);
}

type StateCounts = Record<SubagentState, number>;

function countStates(agents: readonly Subagent[]): StateCounts {
	const counts: StateCounts = { working: 0, waiting: 0, done: 0, failed: 0, stopped: 0, unknown: 0 };
	for (const agent of agents) counts[agent.state] += 1;
	return counts;
}

/** "2 working · 1 done": only the states someone is in, working first, adding up to the team. */
function TeamSummary({ counts }: { counts: StateCounts }) {
	const { t } = useTranslation();
	const parts: { key: string; text: string; className: string }[] = [];
	if (counts.waiting) {
		parts.push({ key: "waiting", text: t("chat.reports.needsYou", { count: counts.waiting }), className: "text-status-needs-you" });
	}
	if (counts.done) {
		parts.push({ key: "done", text: t("chat.subagent.summary.done", { count: counts.done }), className: "text-muted-foreground" });
	}
	if (counts.failed) {
		parts.push({ key: "failed", text: t("chat.subagent.summary.failed", { count: counts.failed }), className: "text-destructive" });
	}
	if (counts.stopped) {
		parts.push({ key: "stopped", text: t("chat.subagent.summary.stopped", { count: counts.stopped }), className: "text-passive" });
	}
	if (counts.unknown) {
		parts.push({ key: "unknown", text: t("chat.subagent.summary.unknown", { count: counts.unknown }), className: "text-passive" });
	}
	if (parts.length === 0) return null;
	return (
		<span className="min-w-0 truncate text-xs tabular-nums">
			{parts.map((part, index) => (
				<Fragment key={part.key}>
					{index > 0 ? <span className="text-passive"> · </span> : null}
					<span className={part.className}>{part.text}</span>
				</Fragment>
			))}
		</span>
	);
}

/**
 * One child as a row: who it is, what it is doing now, and how long it has been at
 * it. It opens the child somewhere else unless `expanded` is given, in which case it
 * is the disclosure for the child's conversation right under it.
 */
export function SubagentRowButton({
	agent,
	harness,
	now,
	onClick,
	expanded,
	}: {
	agent: Subagent;
	harness?: string;
	now: number;
	onClick: () => void;
	expanded?: boolean;
	}) {
	const elapsed = elapsedLabel(agent, now);
	return (
		<Pressable
			type="button"
			onClick={onClick}
			aria-expanded={expanded}
			data-thread-anchor=""
			// A list row, not a raised button: `activity-summary-button` keeps the chat's
			// press-scale off it, the same as the other timeline disclosures.
			// The mark, the time and the chevron are centred on the row's two lines. Like the
			// turn's other steps, hover brightens the text rather than filling a slab the width
			// of the chat; keyboard focus still shows a fill.
			className="activity-summary-button group/agent flex w-full min-w-0 select-none items-center gap-2 py-1.5 text-left outline-none focus-visible:rounded-md focus-visible:bg-interactive-hover"
		>
			<SubagentAvatar harness={agent.harness ?? harness} state={agent.state} centered />
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="flex min-w-0 items-baseline gap-2">
					<span className="min-w-0 truncate text-xs font-medium text-foreground group-hover/agent:text-foreground">
						{agent.title}
					</span>
					<SubagentTypeLabel agent={agent} />
				</span>
				{launchedSession(agent.launch) && !agent.report && !agent.error ? <SessionLineText agent={agent} /> : <SubagentLineText agent={agent} />}
			</span>
			<span className="flex shrink-0 items-center gap-2">
				<StateGlyph state={agent.state} />
				{elapsed ? <span className="text-caption tabular-nums text-passive">{elapsed}</span> : null}
				<ChevronRight
					aria-hidden="true"
					className={cn(
						"size-icon-xs shrink-0 text-passive transition-transform group-hover/agent:text-muted-foreground",
						expanded && "rotate-90",
					)}
				/>
			</span>
		</Pressable>
	);
}

/** Where the chat has no Subagents panel, a row opens the child's conversation under itself. */
function InlineSubagentRow({
	agent,
	harness,
	now,
	open,
	onOpenChange,
	disclosureKey,
	disclosureOverrides,
	onDisclosureChange,
}: {
	agent: Subagent;
	harness?: string;
	now: number;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	disclosureKey: string;
	disclosureOverrides?: Readonly<Record<string, boolean>>;
	onDisclosureChange?: (key: string, open: boolean) => void;
}) {
	const reducedMotion = useReducedMotion();
	return (
		<div className="flex min-w-0 flex-col">
			<SubagentRowButton agent={agent} harness={harness} now={now} onClick={() => onOpenChange(!open)} expanded={open} />
			<AnimatePresence initial={false}>
				{open ? (
					<motion.div
						key="detail"
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
						className="overflow-hidden"
					>
						{/* Indented to the row's text: its padding, the mark, and the gap after it. */}
						<div className="pb-2.5 pl-6">
							<SubagentTranscript
								agent={agent}
								disclosureKey={disclosureKey}
								disclosureOverrides={disclosureOverrides}
								onDisclosureChange={onDisclosureChange}
							/>
						</div>
					</motion.div>
				) : null}
			</AnimatePresence>
		</div>
	);
}

/** The provider's agent type, unless it is the default one that says nothing. */
export function SubagentTypeLabel({ agent }: { agent: Subagent }) {
	if (!agent.agentType || agent.agentType === DEFAULT_AGENT_TYPE) return null;
	return <span className="shrink-0 text-caption text-passive">{agent.agentType}</span>;
}

/** How long the child has worked, or did: counting while it works, hidden under a second. */
export function elapsedLabel(agent: Pick<Subagent, "state" | "startedAt" | "endedAt">, now: number): string | undefined {
	const elapsedMs = (agent.endedAt ?? (isUnfinished(agent) ? now : agent.startedAt)) - agent.startedAt;
	return isUnfinished(agent) || elapsedMs >= 1_000 ? formatElapsed(elapsedMs) : undefined;
}

/**
 * The provider mark, with a dot while the child works or after it failed. The dot
 * holds still: the spinner in the status slot already says the child is live.
 */
export function SubagentAvatar({ harness, state, centered = false }: { harness?: string; state: SubagentState; centered?: boolean }) {
	const reducedMotion = useReducedMotion();
	return (
		<span aria-hidden="true" className={cn("relative flex shrink-0", !centered && "mt-px")}>
			<AgentAvatar decorative provider={harness ?? "claude-code"} className="size-4" />
			<AnimatePresence initial={false}>
				{state === "working" || state === "waiting" || state === "failed" ? (
					<motion.span
						key={state}
						initial={reducedMotion ? false : { scale: 0.95, opacity: 0 }}
						animate={{ scale: 1, opacity: 1 }}
						exit={reducedMotion ? { opacity: 0, transition: { duration: 0 } } : { scale: 0.95, opacity: 0 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.normal, ease: EASE_OUT }}
						className={cn(
							"absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full ring-1 ring-background",
							state === "working" ? "bg-status-working" : state === "waiting" ? "bg-status-needs-you" : "bg-destructive",
						)}
					/>
				) : null}
			</AnimatePresence>
		</span>
	);
}

/**
 * The status slot: the chat's working mark (the lattice the live row shows) while
 * working, then a glyph and a word for anything
 * that did not simply finish, so the state never rests on color alone. Done shows
 * nothing: the report under the name and the header's count already say it, so a
 * check on every row is noise. Screen readers still hear it.
 */
export function StateGlyph({ state }: { state: SubagentState }) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	let glyph: ReactNode;
	if (state === "working") {
		glyph = (
			<span role="img" aria-label={t("chat.subagent.state.working")} className="flex">
				<ResponseSpinner />
			</span>
		);
	} else if (state === "waiting") {
		glyph = <span className="text-caption text-status-needs-you">{t("chat.subagent.state.waiting")}</span>;
	} else if (state === "done") {
		glyph = undefined;
	} else if (state === "failed") {
		glyph = (
			<span className="text-caption text-destructive">{t("chat.subagent.state.failed")}</span>
		);
	} else if (state === "stopped") {
		glyph = (
			<span className="flex items-center gap-1 text-caption text-passive">
				<Square aria-hidden="true" className="size-icon-glyph" />
				{t("chat.subagent.state.stopped")}
			</span>
		);
	} else {
		glyph = <span className="text-caption text-passive">{t("chat.subagent.state.unknown")}</span>;
	}
	return (
		<>
			{state === "done" ? <span className="sr-only">{t("chat.subagent.state.done")}</span> : null}
			{/* Stays mounted when the slot empties, so the spinner still fades out. */}
			<AnimatePresence initial={false} mode="popLayout">
				{glyph ? (
					<motion.span
						key={state}
						initial={reducedMotion ? false : { opacity: 0, scale: 0.8 }}
						animate={{ opacity: 1, scale: 1 }}
						exit={reducedMotion ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, scale: 0.8 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.normal, ease: EASE_OUT }}
						className="flex items-center"
					>
						{glyph}
					</motion.span>
				) : null}
			</AnimatePresence>
		</>
	);
}

/** The line of a child that has its own conversation, read from there. */
function SessionLineText({ agent }: { agent: Subagent }) {
	const { snapshot } = useContext(SubagentSourceContext).useConversation(launchedSession(agent.launch), useContext(ChatHostId));
	const steps = useMemo(
		() => (snapshot ? sessionChildTranscript(agent, snapshot.items, true).steps.filter((step) => !step.detail?.sentToChild) : []),
		[agent, snapshot],
	);
	return <SubagentLineText agent={{ ...agent, steps }} />;
}

/** The one line under the name: the report once it is in, otherwise the latest step. */
function SubagentLineText({ agent }: { agent: Subagent }) {
	const { t } = useTranslation();
	const workspaces = useChatLinkWorkspaces();
	const words = (markdown: string) => {
		const marked = markSessionLinks(markdown, (target) => listedSessions(target, workspaces)[0]?.session.title);
		return marked.restore(firstLine(plainText(marked.text)));
	};
	let text: ReactNode;
	let value: string;
	if (agent.state === "failed" && agent.error) {
		value = `error:${agent.error}`;
		text = <span className="text-destructive">{firstLine(agent.error)}</span>;
	} else if (agent.state === "done" && agent.report) {
		value = "report";
		text = words(agent.report);
	} else {
		const line = latestSubagentLine(agent.steps);
		value = lineKey(line);
		if (line.kind === "starting") {
			// Only a child still at work is starting; one that ended before any step says so.
			if (!isUnfinished(agent)) value = "empty";
			text = t(isUnfinished(agent) ? "chat.subagent.line.starting" : "chat.subagent.empty");
		} else if (line.kind === "said") text = words(line.text);
		else if (line.kind === "tool") text = line.name;
		else {
			const verb = line.kind === "command"
				? t(line.running ? "chat.subagent.line.running" : "chat.subagent.line.ran")
				: t(line.running ? "chat.subagent.line.editing" : "chat.subagent.line.edited");
			text = (
				<>
					{verb}{" "}
					<span className="font-mono">{line.kind === "command" ? line.command : line.path}</span>
				</>
			);
		}
	}
	return (
		<span
			className={cn(
				"block min-w-0 truncate text-caption text-muted-foreground",
				agent.state === "working" && "chat-working-shimmer",
			)}
		>
			<ActivityTransition value={value} inline>
				{text}
			</ActivityTransition>
		</span>
	);
}

function lineKey(line: SubagentLine): string {
	switch (line.kind) {
		case "starting":
			return "starting";
		case "said":
			return `said:${line.text}`;
		case "command":
			return `command:${line.running}:${line.command}`;
		case "edit":
			return `edit:${line.running}:${line.path}`;
		case "tool":
			return `tool:${line.running}:${line.name}`;
	}
}

/** Ticks once a second while something is counting, and not at all otherwise. */
export function useNow(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		setNow(Date.now());
		if (!active) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [active]);
	return now;
}

/** Whole seconds, then minutes: the same steps as the turn's own Working row. */
function formatElapsed(ms: number): string {
	if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))}s`;
	const totalMinutes = Math.floor(ms / 60_000);
	if (totalMinutes < 60) return `${totalMinutes}m`;
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

function firstLine(text: string): string {
	return text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
}

/** Enough markdown stripped that a report's first line reads as a sentence. */
function plainText(markdown: string): string {
	return markdown
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s?)/gm, "")
		.replace(/[*_`~]+/g, "");
}
