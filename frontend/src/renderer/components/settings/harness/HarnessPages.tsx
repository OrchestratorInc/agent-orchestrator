import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight } from "@/components/app-icons";
import { useAncestorsUntilFlag } from "../../../hooks/useElementFlag";
import { agentLabel, type AgentId } from "../../../lib/agent-options";
import { cn } from "../../../lib/utils";
import { AgentAvatar } from "../../AgentAvatar";
import { Button } from "../../ui/button";
import { Pressable } from "../../ui/pressable";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import { FOCUS_HIGHLIGHT_MS, HARNESS_TAB_CLASS, HARNESS_TABS_CLASS, useWideLayout } from "./harness-ui";

export function useHarnessPages(selectedAgentId: AgentId | null, onDetailChange?: (open: boolean) => void) {
	const layoutRef = useRef<HTMLDivElement>(null);
	const detailRef = useRef<HTMLDivElement>(null);
	const [focusAgentId, focusPrimaryAction] = useState<AgentId | null>(null);
	const highlightTimerRef = useRef<number | null>(null);
	const [highlightedAgentId, setHighlightedAgentId] = useState<AgentId | null>(null);
	// Wide layouts keep the list beside the open harness; narrow ones swap between them.
	const split = useWideLayout(layoutRef);
	useEffect(() => {
		onDetailChange?.(selectedAgentId !== null && !split);
	}, [onDetailChange, selectedAgentId, split]);
	useEffect(() => () => onDetailChange?.(false), [onDetailChange]);

	useEffect(() => {
		const detail = detailRef.current;
		if (!focusAgentId || focusAgentId !== selectedAgentId || !detail) return;
		focusPrimaryAction(null);
		// No scrollIntoView: the open page always fills the dialog, whose body does not
		// scroll, and scrolling it anyway shifts the page up with no way back.
		const primaryAction = detail.querySelector<HTMLElement>("[data-harness-primary-action]:not(:disabled)");
		(primaryAction ?? detail.querySelector<HTMLElement>("[role=tab][data-state=active]"))?.focus({ preventScroll: true });
	}, [focusAgentId, selectedAgentId]);

	const highlight = useCallback((agentId: AgentId) => {
		setHighlightedAgentId(agentId);
		highlightTimerRef.current = window.setTimeout(() => setHighlightedAgentId(null), FOCUS_HIGHLIGHT_MS);
	}, []);
	useEffect(() => () => {
		if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
	}, []);

	// The list and the open page each scroll on their own, so the layout always
	// fills the Settings body and the body itself never scrolls. Its scrolling is
	// switched off in styles.css, but overflow: hidden keeps any earlier offset and
	// still yields to focus or scrollIntoView, so hold the body at the top.
	useLayoutEffect(() => {
		const body = layoutRef.current?.closest<HTMLElement>(".settings-thin-scrollbar");
		if (!body) return;
		const toTop = () => { if (body.scrollTop !== 0) body.scrollTop = 0; };
		toTop();
		body.addEventListener("scroll", toTop);
		return () => body.removeEventListener("scroll", toTop);
	}, []);
	useAncestorsUntilFlag(layoutRef, ".settings-thin-scrollbar", "data-harness-detail-ancestor", true);

	return { layoutRef, detailRef, split, highlightedAgentId, highlight, focusPrimaryAction };
}

function HarnessAvatar({ provider, className }: { provider: AgentId; className: string }) {
	if (provider !== "open-interpreter") return <AgentAvatar className={className} decorative provider={provider} />;
	return (
		<svg aria-hidden="true" className={className} viewBox="0 0 200 200">
			<circle cx="100" cy="100" r="86" fill="none" stroke="currentColor" strokeWidth="16" />
		</svg>
	);
}

export function HarnessPages<Agent extends AgentId, Tab extends string>({ pages, agentIds, row, selectedAgentId, onOpen, onBack, tabs, tab, onTabChange }: {
	pages: ReturnType<typeof useHarnessPages>;
	agentIds: readonly Agent[];
	row: (agentId: Agent) => { statusId: string; status?: string; avatarClassName: string | false; muted: boolean; mark?: ReactNode };
	selectedAgentId: Agent | null;
	onOpen: (agentId: Agent) => void;
	onBack: () => void;
	tabs: readonly { value: Tab; label: string; content: ReactNode; fill?: boolean }[];
	tab: Tab;
	onTabChange: (tab: Tab) => void;
}) {
	const { t } = useTranslation();
	const { layoutRef, detailRef, split, highlightedAgentId } = pages;
	const highlighted = selectedAgentId !== null && highlightedAgentId === selectedAgentId;
	return <div ref={layoutRef} data-harness-detail="" className={cn("relative flex w-full min-w-0 max-w-full min-h-0 flex-1 overflow-hidden", split ? "items-stretch overflow-clip rounded-xl border border-border bg-(--color-bg-primary)" : "flex-col")}>
		{split || !selectedAgentId ? (
			<div className={cn("harness-list-scrollbar relative flex min-h-0 flex-col divide-y divide-border overflow-y-auto overscroll-contain", split
				? "w-64 shrink-0 bg-(--color-bg-secondary)"
				: "w-full flex-1 rounded-lg border border-border")}>
				{agentIds.map((agentId) => {
					const { statusId, status, avatarClassName, muted, mark } = row(agentId);
					const selected = split && selectedAgentId === agentId;
					return <Pressable key={agentId}
						aria-label={t("settings.harness.openDetails", { agent: agentLabel(agentId) })}
						// The status mark is visual only; its words reach screen readers here.
						aria-describedby={statusId}
						aria-current={selected ? "true" : undefined}
						className={cn("flex w-full shrink-0 items-center gap-3 px-3", split ? "min-h-11" : "min-h-12", selected ? "bg-(--color-bg-tertiary) font-medium" : "hover:bg-(--color-interactive-hover)")}
						data-agent={agentId}
						onClick={() => onOpen(agentId)}
					>
						{/* sr-only is absolutely positioned: the list is `relative` so these stay inside its scroll box instead of stretching the app shell. */}
						<span id={statusId} className="sr-only">{status}</span>
						<HarnessAvatar className={cn("shrink-0", split ? "size-5" : "size-6", avatarClassName)} provider={agentId} />
						<span className={cn("min-w-0 flex-1 truncate text-sm", !muted || selected ? "text-settings-label" : "text-settings-muted")}>{agentLabel(agentId)}</span>
						{mark}
						{split ? null : <ChevronRight className="size-icon-md shrink-0 text-settings-muted" aria-hidden="true" />}
					</Pressable>;
				})}
				{agentIds.length === 0 ? <p className="px-3 py-6 text-center text-sm text-settings-muted">{t("settings.harness.noResults")}</p> : null}
			</div>
		) : null}
		{selectedAgentId ? (
			<div
				className={cn("flex min-h-0 w-full min-w-0 flex-1 flex-col gap-4 overflow-hidden", split && "p-5")}
				data-agent={selectedAgentId}
				data-focus-highlighted={highlighted ? "" : undefined}
				ref={detailRef}
			>
				{split ? null : <div className="shrink-0">
					<Button type="button" size="sm" variant="quiet" className="-ml-2.5" onClick={onBack}>
						<span className="inline-flex items-center gap-1"><ChevronLeft aria-hidden="true" />{t("settings.harness.allHarnesses")}</span>
					</Button>
				</div>}
				<div className={cn("-mx-2 flex shrink-0 items-center gap-3 rounded-lg px-2 py-1 transition duration-moderate", highlighted && "bg-accent-weak ring-2 ring-inset ring-accent")}>
					<HarnessAvatar className="size-7 shrink-0" provider={selectedAgentId} />
					{/* Pane title: one step above row labels (15px), below the page heading. */}
					<span className="min-w-0 flex-1 text-subtitle font-semibold leading-6 text-settings-label" id={`harness-agent-${selectedAgentId}`}>{agentLabel(selectedAgentId)}</span>
				</div>
				<Tabs className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" value={tabs.some(({ value }) => value === tab) ? tab : "account"} onValueChange={(value) => onTabChange(value as Tab)}>
					{/* oxlint-disable-next-line shadcn/require-static-classes -- the harness page's underlined tabs, styled in harness-ui */}
					<TabsList className={HARNESS_TABS_CLASS} aria-label={t("settings.harness.detailTabs", { agent: agentLabel(selectedAgentId) })}>
						{/* oxlint-disable-next-line shadcn/require-static-classes -- as above */}
						{tabs.map(({ value, label }) => <TabsTrigger key={value} className={HARNESS_TAB_CLASS} value={value}>{label}</TabsTrigger>)}
					</TabsList>
					{tabs.map(({ value, content, fill }) => <TabsContent key={value} value={value}
						// oxlint-disable-next-line shadcn/no-restyle -- the panel is the scroll area itself, so the keyboard scrolls it and its top padding scrolls away
						className={cn("min-h-0 min-w-0 pt-4", fill ? "overflow-hidden data-[state=active]:flex data-[state=active]:flex-col" : "settings-thin-scrollbar overflow-x-hidden overflow-y-auto overscroll-contain")}>{content}</TabsContent>)}
				</Tabs>
			</div>
		) : null}
	</div>;
}
