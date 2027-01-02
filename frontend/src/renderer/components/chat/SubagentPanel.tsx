/**
 * The inspector's Subagents tab: every subagent this chat launched, and one child's
 * conversation at a time.
 *
 * The team card in the chat says who is working; this is where the reader follows one
 * of them closely while the parent chat stays in view. A subagent Orchestrator runs also
 * takes messages and answers here. One its provider runs is read-only: it takes its
 * instructions from the parent agent.
 */

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { InspectorSection } from "@aoagents/product-ui";
import { ArrowLeft, ArrowUp, ChevronDown, ChevronRight, Plus } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import {
	elapsedLabel,
	OpenSubagentContext,
	StateGlyph,
	SubagentAvatar,
	SubagentTypeLabel,
	useNow,
} from "./SubagentTeam";
import { ProviderMark } from "./ProviderMark";
import { SubagentComposer } from "./SubagentComposer";
import { SubagentTranscript } from "./SubagentTranscript";
import { isSubagentSpawn, isUnfinished, launchedSession, nestedSubagents, readSubagent, sessionChildTranscript, type Subagent, type SubagentEntry, type SubagentRef, type SubagentSession } from "./subagent-team";
import { SubagentSourceContext } from "../../hooks/subagent-source";
import { agentModelDisplayLabel } from "../../lib/agent-model-choices";
import { readableModelLabel } from "../../lib/model-variants";
import { BubbleReplies, ChatHostId, LiveWorkingMarkOverride } from "./ChatTimelineItems";
import { ChatLinkSessionScope, ChatSubagentLinks } from "./ChatMarkdown";
import { useWorkerUpdateIndex } from "./WorkerUpdates";
import { ChatImageSessionScope } from "./chat-image-source";
import { activeTurn, hiddenTimelineTurnIds, type ChatModel } from "../../types/conversation";

const NO_MODELS: ChatModel[] = [];
const NO_SESSIONS: ReadonlyMap<string, SubagentSession> = new Map();

/** A section lists this many children, newest first; the rest fold behind Show more. */
const ROWS_COLLAPSED = 10;

/**
 * What a chat host gives the timeline so it can show subagents in the inspector.
 * `container` is the tab's body while the tab is showing, `reveal` brings the tab up,
 * and `onAvailableChange` says whether the chat has any subagents to list at all, or undefined while that is not known.
 */
export type SubagentPanelHost = {
	container: HTMLElement | null;
	reveal: () => void;
	onAvailableChange: (available: boolean | undefined) => void;
	/** Set where each subagent opens in a tab of its own, as an orchestrator's workers do; `container` is then the open tab's body. */
	tabs?: SubagentTabsHost;
	/** The chat's model catalog, so the read-only composer draws the side chat's model control. */
	models?: ChatModel[];
};

export type SubagentTabsHost = {
	/** The subagent whose tab is in front. */
	openId?: string;
	open: (id: string) => void;
	/** Every subagent of the chat, or undefined once the chat is gone. */
	onChange: (subagents: SubagentEntry[] | undefined) => void;
};

export function SubagentPanel({
	subagents,
	sessions,
	openId,
	onOpen,
	onBack,
	inTab = false,
	harness,
	models = NO_MODELS,
	disclosureOverrides,
	onDisclosureChange,
}: {
	subagents: readonly SubagentRef[];
	/** The sessions of the subagents Orchestrator runs. */
	sessions?: ReadonlyMap<string, SubagentSession>;
	/** The child whose conversation is showing; the list shows when unset or gone. */
	openId?: string;
	onOpen: (launchId: string) => void;
	onBack: () => void;
	/** The open child has a tab of its own, which names it: no list to go back to. */
	inTab?: boolean;
	harness?: string;
	/** For the read-only composer's model control, as the side chat draws it. Empty hides it. */
	models?: ChatModel[];
	disclosureOverrides?: Readonly<Record<string, boolean>>;
	onDisclosureChange?: (key: string, open: boolean) => void;
}) {
	const agents = useMemo(
		() => subagents.map((ref) => readSubagent(ref.launch, ref.steps, ref.live, ref.stopped)),
		[subagents],
	);
	const now = useNow(agents.some(isUnfinished));
	const open = openId ? agents.find((agent) => agent.launch.id === openId || launchedSession(agent.launch) === openId) : undefined;
	// The list and a conversation replace each other, so the focused control leaves the
	// page with them. Opening a row from this list moves focus to Back, and Back returns
	// it to the row it left. A child opened from the chat leaves focus in the chat.
	const rootRef = useRef<HTMLDivElement>(null);
	const [focusBackFor, setFocusBackFor] = useState<string>();
	const returnFocusTo = useRef<string | undefined>(undefined);
	const openFromList = useCallback(
		(launchId: string) => {
			setFocusBackFor(launchId);
			onOpen(launchId);
		},
		[onOpen],
	);
	const back = useCallback(() => {
		returnFocusTo.current = openId;
		setFocusBackFor(undefined);
		onBack();
	}, [onBack, openId]);
	useEffect(() => {
		const launchId = returnFocusTo.current;
		if (open || !launchId) return;
		returnFocusTo.current = undefined;
		const rows = rootRef.current?.querySelectorAll<HTMLElement>("[data-subagent-row]") ?? [];
		Array.from(rows).find((row) => row.dataset.subagentRow === launchId)?.focus();
	}, [open]);

	const panel = (
		<div
			ref={rootRef}
			data-testid="subagent-panel"
			className="cursor-chat-surface flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background [font-size:14px]"
		>
			{open ? (
				<SubagentConversation
					key={launchedSession(open.launch) ?? open.launch.id}
					agent={open}
					session={sessions?.get(launchedSession(open.launch) ?? "")}
					harness={harness}
					models={models}
					modelsHarness={harness}
					now={now}
					onBack={inTab ? undefined : back}
					autoFocusBack={focusBackFor === open.launch.id}
					disclosureOverrides={disclosureOverrides}
					onDisclosureChange={onDisclosureChange}
				/>
			) : inTab ? null : (
				<SubagentList agents={agents} harness={harness} now={now} onOpen={openFromList} />
			)}
		</div>
	);
	if (!inTab) return panel;
	// A subagent is not the orchestrator: its tab reads like a worker's, without the chat's bubbles and face.
	return (
		<LiveWorkingMarkOverride.Provider value={undefined}>
			<BubbleReplies.Provider value={false}>{panel}</BubbleReplies.Provider>
		</LiveWorkingMarkOverride.Provider>
	);
}

/** Working children first, then the finished ones; the newest at the top of each. */
function SubagentList({
	agents,
	harness,
	now,
	onOpen,
}: {
	agents: readonly Subagent[];
	harness?: string;
	now: number;
	onOpen: (launchId: string) => void;
}) {
	const { t } = useTranslation();
	const newestFirst = [...agents].reverse();
	const working = newestFirst.filter(isUnfinished);
	const finished = newestFirst.filter((agent) => !isUnfinished(agent));

	// The inspector's own body and sections, as Summary and Artifacts draw theirs.
	return (
		<div className="board-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden pt-0.5 pb-3">
			{agents.length === 0 ? (
				<p className="px-3 pt-2 text-xs text-muted-foreground">{t("chat.subagent.panel.empty")}</p>
			) : null}
			<SubagentGroup label={t("chat.subagent.state.working")} agents={working} harness={harness} now={now} onOpen={onOpen} />
			<SubagentGroup label={t("chat.subagent.panel.finished")} agents={finished} harness={harness} now={now} onOpen={onOpen} />
		</div>
	);
}

/** One section: a Summary-style header, then a row per child, the newest ten until asked. */
function SubagentGroup({
	label,
	agents,
	harness,
	now,
	onOpen,
}: {
	label: string;
	agents: readonly Subagent[];
	harness?: string;
	now: number;
	onOpen: (launchId: string) => void;
}) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	if (agents.length === 0) return null;
	const folding = agents.length > ROWS_COLLAPSED;
	const rows = expanded ? agents : agents.slice(0, ROWS_COLLAPSED);
	// Folded, the last two rows fade toward the control, so the list visibly runs on.
	const fade = (index: number) =>
		folding && !expanded ? (index === rows.length - 1 ? "opacity-25" : index === rows.length - 2 ? "opacity-60" : undefined) : undefined;
	return (
		<div role="group" aria-label={label}>
			<InspectorSection surface={false} title={`${label} · ${agents.length}`}>
				<ul className="flex min-w-0 flex-col">
					{rows.map((agent, index) => (
						<li key={agent.launch.id} className={fade(index)}>
							<SubagentListRow agent={agent} harness={harness} now={now} onClick={() => onOpen(agent.launch.id)} />
						</li>
					))}
					{folding ? (
						<li>
							<Pressable
								aria-expanded={expanded}
								className="flex min-h-8 w-full min-w-0 items-center justify-center gap-1.5 rounded-md px-1 text-sm text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:bg-interactive-hover"
								onClick={() => setExpanded((current) => !current)}
							>
								<ChevronDown aria-hidden="true" className={cn("size-icon-sm shrink-0", expanded && "rotate-180")} />
								{expanded
									? t("shell.showLessAgents")
									: t("shell.showMoreAgents", { count: agents.length - ROWS_COLLAPSED })}
							</Pressable>
						</li>
					) : null}
				</ul>
			</InspectorSection>
		</div>
	);
}

/**
 * One child as a line, like Summary's artifact rows: its mark, name and type, then how it
 * stands and how long it took. What it is doing or found shows once it is opened.
 */
function SubagentListRow({
	agent,
	harness,
	now,
	onClick,
}: {
	agent: Subagent;
	harness?: string;
	now: number;
	onClick: () => void;
}) {
	const elapsed = elapsedLabel(agent, now);
	return (
		<Pressable
			data-subagent-row={agent.launch.id}
			className="group/agent flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-1 text-left text-sm transition-colors hover:bg-interactive-hover focus-visible:bg-interactive-hover"
			onClick={onClick}
		>
			<SubagentAvatar harness={agent.harness ?? harness} state={agent.state} centered />
			<span className="min-w-0 truncate text-foreground">{agent.title}</span>
			<SubagentTypeLabel agent={agent} />
			<span className="ml-auto flex shrink-0 items-center gap-2">
				<StateGlyph state={agent.state} />
				{elapsed ? <span className="shrink-0 text-caption tabular-nums text-passive">{elapsed}</span> : null}
				<ChevronRight
					aria-hidden="true"
					className="size-icon-xs shrink-0 text-passive group-hover/agent:text-muted-foreground"
				/>
			</span>
		</Pressable>
	);
}

/** One child's conversation under a header that leads back to the list. */
function SubagentConversation({
	agent,
	session,
	parentTitle,
	harness,
	models,
	modelsHarness,
	now,
	onBack,
	autoFocusBack,
	disclosureOverrides,
	onDisclosureChange,
}: {
	agent: Subagent;
	session?: SubagentSession;
	/** The subagent that started this one; unset under the chat itself. */
	parentTitle?: string;
	harness?: string;
	models: ChatModel[];
	/** The agent whose list `models` is; a nested child's `harness` is its parent's instead. */
	modelsHarness?: string;
	now: number;
	/** Unset in the child's own tab, which already names it and closes it. */
	onBack?: () => void;
	/** Opened from the list: focus starts on Back, where the reader's row was. */
	autoFocusBack: boolean;
	disclosureOverrides?: Readonly<Record<string, boolean>>;
	onDisclosureChange?: (key: string, open: boolean) => void;
}) {
	const { t } = useTranslation();
	const childSession = launchedSession(agent.launch);
	const subagentKind = isSubagentSpawn(agent.launch);
	const hostId = useContext(ChatHostId);
	const source = useContext(SubagentSourceContext);
	const [openNested, setOpenNested] = useState<Subagent["launch"]>();
	const child = source.useConversation(childSession, hostId, openNested && launchedSession(openNested) ? "hidden" : undefined);
	const childSnapshot = child.snapshot;
	const childItems = useMemo(() => {
		if (!childSnapshot) return undefined;
		const dropped = new Set([...hiddenTimelineTurnIds(childSnapshot), ...childSnapshot.turns.filter((turn) => turn.rolledBack).map((turn) => turn.id)]);
		return childSnapshot.items.filter((item) => !item.turnId || !dropped.has(item.turnId) || (item.kind === "activity" && item.activityKind === "ao_action"));
	}, [childSnapshot]);
	const { hasOlder, isLoadingOlder, loadOlder } = child;
	const shown = useMemo(() => {
		if (!childSession || !childItems) return agent;
		const transcript = sessionChildTranscript(agent, childItems, !hasOlder);
		// A subagent's result is its last message, so it is already there.
		return subagentKind ? { ...transcript, report: undefined } : transcript;
	}, [agent, childItems, childSession, hasOlder, subagentKind]);
	// A subagent that takes messages opens at its newest one and follows it.
	const transcript = useRef<HTMLDivElement>(null);
	const atEnd = useRef(subagentKind);
	useLayoutEffect(() => {
		if (atEnd.current && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
	}, [shown, openNested]);
	const nestedSessions = source.useSessions(childItems?.some(isSubagentSpawn) ? childSession : undefined, hostId) ?? NO_SESSIONS;
	const nestedReports = useWorkerUpdateIndex(childItems)?.latest;
	const running = childSnapshot !== undefined && activeTurn(childSnapshot) !== undefined;
	const nested = useMemo(
		() => (childItems && nestedReports ? nestedSubagents(childItems, nestedReports, nestedSessions, running) : undefined),
		[childItems, nestedReports, nestedSessions, running],
	);
	const openNestedLaunch = useCallback((id: string) => {
		setOpenNested(nested?.launches.find((entry) => entry.id === id));
	}, [nested]);
	const openNestedLink = useCallback(
		(sessionId: string) => {
			const launch = nested?.launches.find((entry) => launchedSession(entry) === sessionId);
			if (launch) setOpenNested(launch);
			return launch !== undefined;
		},
		[nested],
	);
	const elapsed = elapsedLabel(agent, now);
	const childHarness = session?.harness ?? agent.harness ?? harness;
	const ranModel = session?.model || childSnapshot?.turns.findLast((turn) => turn.model)?.model || agent.model;
	const ranModelLabel = useMemo(() => {
		if (!ranModel) return undefined;
		const catalog = childHarness === modelsHarness ? models : NO_MODELS;
		if (ranModel === "default") {
			const listed = catalog.find((model) => model.default)?.displayName;
			return listed ? agentModelDisplayLabel(childHarness, listed) : t("agentSwitch.defaultModel");
		}
		// A family alias such as "haiku" can run an older model than today's list names, so it gets no version.
		const alias = !/\d/.test(ranModel.replace(/\[.*$/, ""));
		const listed = alias ? undefined : catalog.find((model) => model.id === ranModel)?.displayName;
		return agentModelDisplayLabel(childHarness, listed ?? readableModelLabel(ranModel));
	}, [childHarness, modelsHarness, models, ranModel, t]);
	const backLabel = parentTitle ?? t("chat.subagent.panel.back");
	const backButton = useRef<HTMLButtonElement>(null);
	const quietFocus = useRef(false);
	useEffect(() => {
		if (!autoFocusBack) return;
		quietFocus.current = true;
		backButton.current?.focus();
	}, [autoFocusBack]);
	const nestedLaunch = nested?.launches.find((entry) => entry.id === openNested?.id);
	if (nested && nestedLaunch) {
		return (
			<SubagentConversation
				key={nestedLaunch.id}
				agent={readSubagent(nestedLaunch, nested.steps.get(nestedLaunch.id) ?? [], nested.live.has(nestedLaunch.id))}
				session={nestedSessions.get(launchedSession(nestedLaunch) ?? "")}
				parentTitle={agent.title}
				harness={agent.harness}
				models={models}
				modelsHarness={modelsHarness}
				now={now}
				onBack={() => setOpenNested(undefined)}
				autoFocusBack
				disclosureOverrides={disclosureOverrides}
				onDisclosureChange={onDisclosureChange}
			/>
		);
	}
	// One working in its parent's folder links to files there.
	const linkScope = subagentKind && !session?.workspacePublished ? undefined : childSession;

	return (
		<>
			<div className={cn("flex min-w-0 shrink-0 items-center gap-2 py-1.5 pr-3", onBack ? "border-b border-border pl-1.5" : "pl-4")}>
				{onBack ? (
					<>
						<Tooltip>
							<TooltipTrigger
								asChild
								onFocus={(event) => { if (quietFocus.current) event.preventDefault(); }}
								// Still the active element when only the window lost focus: coming back stays quiet.
								onBlur={(event) => { quietFocus.current = document.activeElement === event.currentTarget; }}
							>
								<Button ref={backButton} type="button" variant="ghost" size="icon-sm" aria-label={backLabel} onClick={onBack}>
									<ArrowLeft aria-hidden="true" className="size-icon-sm" />
								</Button>
							</TooltipTrigger>
							<TooltipContent>{backLabel}</TooltipContent>
						</Tooltip>
						<SubagentAvatar harness={agent.harness ?? harness} state={agent.state} />
					</>
				) : null}
				<span className="flex min-w-0 flex-1 items-baseline gap-2">
					{parentTitle ? <span className="min-w-0 shrink truncate text-xs text-muted-foreground">{parentTitle} /</span> : null}
					<h3 className={onBack ? "min-w-0 truncate text-xs font-medium text-foreground" : "sr-only"}>
						{agent.title}
					</h3>
					<SubagentTypeLabel agent={agent} />
					{session?.model ? <span className="shrink-0 text-caption text-passive">{session.model}</span> : null}
				</span>
				{!onBack && agent.state === "done" ? <span aria-hidden="true" className="text-caption text-passive">{t("chat.subagent.state.done")}</span> : null}
				<StateGlyph state={agent.state} />
				{elapsed ? <span className="text-caption tabular-nums text-passive">{elapsed}</span> : null}
			</div>
			{/* Scrolls like the chat beside it: no painted track, and long words wrap instead of widening it. */}
			<div
				ref={transcript}
				onScroll={({ currentTarget: box }) => {
					atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
				}}
				className="cursor-chat-timeline scrollbar-none min-h-0 flex-1 select-text overflow-y-auto overflow-x-hidden px-4 py-4 wrap-break-word"
			>
				{childSession && (child.unavailable || child.error) ? (
					<p role="status" className="pb-3 text-caption text-passive">{child.unavailable?.message ?? child.error}</p>
				) : null}
				{childSession && hasOlder ? (
					<div className="flex justify-center pb-3">
						<Button type="button" size="sm" variant="quiet" disabled={isLoadingOlder} onClick={loadOlder}>
							{t("sideChat.loadEarlierMessages")}
						</Button>
					</div>
				) : null}
				<ChatImageSessionScope sessionId={linkScope}>
					<ChatLinkSessionScope sessionId={linkScope}>
						<ChatSubagentLinks open={openNestedLink}>
							<OpenSubagentContext.Provider value={openNestedLaunch}>
								<SubagentTranscript
									agent={shown}
									nested={nested}
									disclosureKey={`subagent-panel:${childSession ?? agent.launch.id}`}
									disclosureOverrides={disclosureOverrides}
									onDisclosureChange={onDisclosureChange}
								/>
							</OpenSubagentContext.Provider>
						</ChatSubagentLinks>
					</ChatLinkSessionScope>
				</ChatImageSessionScope>
			</div>
			{subagentKind && childSession && childSnapshot && !session?.isTerminated && !source.viewOnly ? (
				<SubagentComposer sessionId={childSession} hostId={hostId} snapshot={childSnapshot} />
			) : (
				<ReadOnlyComposer model={ranModelLabel} harness={childHarness} viewOnly={source.viewOnly} />
			)}
		</>
	);
}

/**
 * Where a chat has its composer, a provider's own subagent shows the side chat's composer
 * switched off: why it takes no message, in place of "Message the agent…", over the same
 * tools, each disabled. The model is the one the child ran, as text: nothing here changes it.
 */
function ReadOnlyComposer({ model, harness, viewOnly }: { model?: string; harness?: string; viewOnly?: boolean }) {
	const { t } = useTranslation();
	return (
		<div className="cursor-chat-composer-dock shrink-0 px-4 pb-3">
			<div
				data-testid="subagent-read-only-composer"
				className="cursor-chat-composer mx-auto flex w-full max-w-3xl cursor-default flex-col gap-1.5 px-3 pt-3 pb-3"
			>
				<p className="min-h-[4.5rem] py-1 pl-[7px] text-base! leading-relaxed text-muted-foreground">
					{t(viewOnly ? "chat.shared.viewOnly" : "chat.subagent.readOnly")}
				</p>
				<div className="flex h-7 items-center gap-1.5">
					<div className="flex min-w-0 flex-1 items-center gap-0.5">
						<Button
							type="button"
							variant="quiet"
							size="icon-sm"
							shape="pill"
							disabled
							aria-label={t("sideChat.attachAFile")}
							className="shrink-0"
						>
							<Plus aria-hidden="true" className="size-icon-sm" />
						</Button>
						{model ? (
							<span data-testid="subagent-read-only-model" className="flex min-w-0 items-center gap-1 px-3 text-control text-passive">
								{harness ? <ProviderMark provider={harness} className="size-icon-sm" /> : null}
								<span className="sr-only">{t("agentSwitch.model")} </span>
								<span className="min-w-0 truncate">{model}</span>
							</span>
						) : null}
					</div>
					<Button type="button" variant="primary" size="icon-sm" shape="pill" disabled aria-label={t("sideChat.sendMessage")}>
						<ArrowUp aria-hidden="true" className="size-icon-sm" />
					</Button>
				</div>
			</div>
		</div>
	);
}
