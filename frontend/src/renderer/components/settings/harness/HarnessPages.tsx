import { ChevronLeft, ChevronRight } from "@/components/app-icons";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useAncestorsUntilFlag } from "../../../hooks/useElementFlag";
import { AGENT_OPTIONS, agentLabel, type AgentId } from "../../../lib/agent-options";
import { isUnusedBuiltInAgent, type AgentInfo } from "../../../lib/agent-select-options";
import { cn } from "../../../lib/utils";
import { AgentAvatar } from "../../AgentAvatar";
import { Button } from "../../ui/button";
import { Pressable } from "../../ui/pressable";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import { FOCUS_HIGHLIGHT_MS, useWideLayout, type HarnessDetailTab } from "./harness-ui";

const AUTH_STATE_RANK = { authorized: 0, not_applicable: 0, unauthorized: 1, configured: 2, unknown: 2 };
const INSTALL_STATE_RANK = { installed: 0, unknown: 1, not_installed: 2 };

export function useHarnessNavigation<Id extends AgentId>({
	agents, isListed, readiness, search, target, pinned, focusReady = true, onFocus, onSelect, onLeaveAccount, onDetailChange,
}: {
	agents: readonly Id[];
	isListed?: (id: Id) => boolean;
	readiness: ReadonlyMap<string, AgentInfo>;
	search: string;
	target?: Id | null;
	pinned: readonly (Id | null | undefined)[];
	focusReady?: boolean;
	onFocus?: (id: Id) => boolean;
	onSelect: (id: Id | null) => void;
	onLeaveAccount: () => void;
	onDetailChange?: (open: boolean) => void;
}) {
	const layoutRef = useRef<HTMLDivElement>(null);
	const detailRef = useRef<HTMLDivElement>(null);
	const split = useWideLayout(layoutRef);
	const [selectedId, setSelected] = useState<Id | null>(null);
	const selected = selectedId && agents.includes(selectedId) ? selectedId : null;
	const [tab, setTab] = useState<HarnessDetailTab>("account");
	const [highlight, setHighlight] = useState<Id | null>(null);
	const focused = useRef(false);
	const focusAction = useRef(false);
	const query = search.trim().toLowerCase();
	const rows = agents.filter((id) => {
		if (id === target) return true;
		if (isListed && !isListed(id)) return false;
		return pinned.includes(id) || agentLabel(id).toLowerCase().includes(query);
	})
		.sort((left, right) => {
			const a = readiness.get(left);
			const b = readiness.get(right);
			return Number(isUnusedBuiltInAgent(a)) - Number(isUnusedBuiltInAgent(b))
				|| AUTH_STATE_RANK[a?.authentication.state ?? "unknown"] - AUTH_STATE_RANK[b?.authentication.state ?? "unknown"]
				|| INSTALL_STATE_RANK[a?.installation.state ?? "unknown"] - INSTALL_STATE_RANK[b?.installation.state ?? "unknown"]
				|| AGENT_OPTIONS.indexOf(left) - AGENT_OPTIONS.indexOf(right);
		});
	const selectDetail = (id: Id | null) => {
		onSelect(id);
		setSelected(id);
		setTab("account");
	};
	const openDetail = (id: Id | null) => {
		if (id !== target) focused.current = true;
		selectDetail(id);
	};
	const changeTab = (next: HarnessDetailTab) => {
		if (next !== "account") onLeaveAccount();
		setTab(next);
	};
	const match = split && (!selected || !rows.includes(selected)) ? rows[0] ?? null : selected;
	const shortcut = target && rows.includes(target) ? target : null;
	const selectMatch = useEffectEvent(selectDetail);
	const openShortcut = useEffectEvent((id: Id) => {
		focused.current = true;
		focusAction.current = onFocus?.(id) ?? true;
		selectDetail(id);
		setHighlight(id);
	});
	useEffect(() => {
		if (!focusReady) return;
		if (shortcut && !focused.current) openShortcut(shortcut);
		else if (match !== selectedId) selectMatch(match);
	}, [focusReady, shortcut, match, selectedId]);
	useEffect(() => {
		if (!highlight) return;
		const timer = window.setTimeout(() => setHighlight(null), FOCUS_HIGHLIGHT_MS);
		return () => window.clearTimeout(timer);
	}, [highlight]);
	useEffect(() => {
		if (!focusAction.current || !selected || selected !== highlight) return;
		focusAction.current = false;
		const detail = detailRef.current;
		const action = detail?.querySelector<HTMLElement>("[data-harness-primary-action]:not(:disabled)");
		(action ?? detail?.querySelector<HTMLElement>("[role=tab][data-state=active]"))?.focus({ preventScroll: true });
	}, [selected, highlight]);
	useEffect(() => {
		onDetailChange?.(selected !== null && !split);
	}, [onDetailChange, selected, split]);
	useEffect(() => () => onDetailChange?.(false), [onDetailChange]);

	useAncestorsUntilFlag(layoutRef, ".settings-thin-scrollbar", "data-harness-detail-ancestor", true);
	useLayoutEffect(() => {
		const body = layoutRef.current?.closest<HTMLElement>(".settings-thin-scrollbar");
		if (!body) return;
		const toTop = () => { if (body.scrollTop !== 0) body.scrollTop = 0; };
		toTop();
		body.addEventListener("scroll", toTop);
		return () => body.removeEventListener("scroll", toTop);
	}, []);

	return { layoutRef, detailRef, split, rows, selected, openDetail, tab, changeTab, highlight };
}

type HarnessRow = { status?: string; muted: boolean; unused?: boolean; indicator?: ReactNode };
type HarnessPanels = Record<"account" | "models", ReactNode> & Partial<Record<HarnessDetailTab, ReactNode>>;

export function HarnessPages<Id extends AgentId>({ navigation, row, panels, beforeList, loading, statusPrefix = "" }: {
	navigation: ReturnType<typeof useHarnessNavigation<Id>>;
	row: (id: Id) => HarnessRow;
	panels: HarnessPanels | null;
	beforeList?: ReactNode;
	loading?: ReactNode;
	statusPrefix?: string;
}) {
	const { t } = useTranslation();
	const { layoutRef, detailRef, split, rows, selected, openDetail, tab, changeTab, highlight } = navigation;
	const restoreRow = useRef<Id | null>(null);
	const focusTab = useRef(false);
	useLayoutEffect(() => {
		if (restoreRow.current && !selected) {
			layoutRef.current?.querySelector<HTMLElement>(`button[data-agent="${restoreRow.current}"]`)?.focus();
			restoreRow.current = null;
		}
		if (focusTab.current && selected) {
			detailRef.current?.querySelector<HTMLElement>("[role=tab][data-state=active]")?.focus({ preventScroll: true });
			focusTab.current = false;
		}
	}, [selected, layoutRef, detailRef]);
	const labels = {
		account: t("settings.harness.tabAccount"), models: t("settings.harness.tabModels"), health: t("settings.harness.tabHealth"),
		abilities: t("settings.harness.tabAbilities"), plugins: t("settings.harness.tabPlugins"),
		connectors: t("settings.harness.tabConnectors"), import: t("settings.harness.tabImport"),
	};
	const tabs = (Object.keys(labels) as HarnessDetailTab[]).filter((key) => panels?.[key] != null);
	const active = tabs.includes(tab) ? tab : "account";
	useEffect(() => {
		if (active !== tab) changeTab(active);
	}, [active, tab, changeTab]);
	return <>
		{split || !selected ? beforeList : null}
		<div ref={layoutRef} data-harness-detail="" className={cn("relative flex w-full min-w-0 max-w-full min-h-0 flex-1 flex-col overflow-hidden", split && "flex-row items-stretch overflow-clip rounded-xl border border-border bg-(--color-bg-primary)")}>
			{loading ?? (split || !selected ? (
				<div className={cn("relative flex min-h-0 flex-col harness-list-scrollbar divide-y divide-border overflow-y-auto overscroll-contain",
					split ? "h-full max-h-full w-64 shrink-0 bg-(--color-bg-secondary)" : "w-full flex-1 rounded-lg border border-border")}>
					{rows.map((id) => {
						const { status, muted, unused, indicator } = row(id);
						const current = split && selected === id;
						const statusId = `${statusPrefix}harness-list-status-${id}`;
						return <Pressable key={id}
							aria-label={t("settings.harness.openDetails", { agent: agentLabel(id) })}
							aria-describedby={status ? statusId : undefined}
							aria-current={current ? "true" : undefined}
							className={cn("flex w-full shrink-0 items-center gap-3 px-3 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", split ? "min-h-11" : "min-h-12",
								current ? "bg-(--color-bg-tertiary) font-medium" : "hover:bg-(--color-interactive-hover)")}
							data-agent={id}
							onClick={() => { focusTab.current = !split; openDetail(id); }}
						>
							{status ? <span id={statusId} className="sr-only">{status}</span> : null}
							<AgentAvatar className={cn("shrink-0", split ? "size-5" : "size-6", muted ? "opacity-45 grayscale" : unused && "grayscale")} decorative provider={id} />
							<span className={cn("min-w-0 flex-1 truncate text-sm", (!muted && !unused) || current ? "text-foreground" : "text-muted-foreground")}>{agentLabel(id)}</span>
							{indicator}
							{split ? null : <ChevronRight className="size-icon-md shrink-0 text-muted-foreground" aria-hidden="true" />}
						</Pressable>;
					})}
					{!rows.length ? <p role="status" className="px-3 py-6 text-center text-sm text-muted-foreground">{t("settings.harness.noResults")}</p> : null}
				</div>
			) : null)}
			{!loading && selected && panels ? (
				<div key={selected} ref={detailRef} data-agent={selected} data-focus-highlighted={highlight === selected ? "" : undefined}
					className={cn("flex min-h-0 w-full min-w-0 flex-1 flex-col gap-4 overflow-hidden", split && "p-5")}>
					{split ? null : <div className="shrink-0">
						<Button type="button" size="sm" variant="quiet" className="-ml-2" onClick={() => { restoreRow.current = selected; openDetail(null); }}>
							<ChevronLeft aria-hidden="true" />{t("settings.harness.allHarnesses")}
						</Button>
					</div>}
					<div className={cn("-mx-2 flex shrink-0 items-center gap-3 rounded-lg px-2 py-1 transition duration-moderate", highlight === selected && "bg-accent-weak ring-2 ring-inset ring-accent")}>
						<AgentAvatar className="size-7 shrink-0" decorative provider={selected} />
						<h2 className="min-w-0 flex-1 text-subtitle font-semibold leading-6 text-foreground" id={`harness-agent-${selected}`}>{agentLabel(selected)}</h2>
					</div>
					<Tabs className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" value={active} onValueChange={(value) => changeTab(value as HarnessDetailTab)}>
						<TabsList variant="underline" aria-label={t("settings.harness.detailTabs", { agent: agentLabel(selected) })}>
							{tabs.map((key) => <TabsTrigger key={key} value={key}>{labels[key]}</TabsTrigger>)}
						</TabsList>
						{tabs.map((key) => <TabsContent key={key} value={key} className={key === "models" || key === "import"
							? "min-h-0 min-w-0 overflow-hidden mt-4 data-[state=active]:flex data-[state=active]:flex-col"
							: "min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain mt-4"}>{panels[key]}</TabsContent>)}
					</Tabs>
				</div>
			) : null}
		</div>
	</>;
}
