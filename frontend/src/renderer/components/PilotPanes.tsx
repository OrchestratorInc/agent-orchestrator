import { useNavigate } from "@tanstack/react-router";
import { Fragment, Suspense, lazy, useEffect, useRef, type ReactNode } from "react";
import { PILOT_PROJECT } from "../../shared/pilot-tree";
import { useTranslation } from "react-i18next";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { activeTab, findTab, focusedPane, hasRoute, panes as allPanes, tabKey, type PilotNode, type PilotPane, type PilotTab } from "../lib/pilot-layout";
import { loadSessionView } from "../lib/session-view-chunk";
import { usePilotLayoutStore } from "../stores/pilot-layout-store";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { BookOpen, Columns2, FolderTree, MessageSquare, MessageSquarePlus, Rows2, SquareTerminal, X } from "./app-icons";
import { CenterPanelShell } from "./CenterPanelShell";
import { LazyChunkBoundary } from "./LazyChunkBoundary";
import { Button } from "./ui/button";
import { chatRole, queueRoleOf, useQueueRoles, useRoleLabel } from "./PilotRoles";
import { PilotTasksForPR } from "./PilotTaskLinks";
import { Pressable } from "./ui/pressable";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "./ui/context-menu";
import { DragTab, PaneDropZones, useTabRowDrop } from "./PilotDrag";
import { PilotTerminal, useDestroyTerminal, useOpenTerminalTab } from "./PilotTerminal";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "./ui/resizable";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const SessionView = lazy(() => loadSessionView().then(module => ({ default: module.SessionView })));
const NewChatPage = lazy(() => import("./NewChatPage").then(module => ({ default: module.NewChatPage })));

/** What the workspace knows about a tab: its title, project name, machine and session. */
export type PilotTabInfo = { title: string; projectName: string; machine?: string; session?: WorkspaceSession };

type Props = {
	describe: (tab: PilotTab) => PilotTabInfo;
	/** Shows the Tasks tab of a project. Chat and new-agent tabs render here. */
	renderTasks: (tab: Extract<PilotTab, { kind: "tasks" }>) => ReactNode;
	/** Shows the read-only Datashard memory of a project. */
	renderMemory: (tab: Extract<PilotTab, { kind: "memory" }>) => ReactNode;
	/** Wraps the content of each tab, for example with the machines of its project. */
	wrap: (tab: PilotTab, content: ReactNode) => ReactNode;
};

/** The pilot's main area: a tree of panes. Each pane has a row of tabs. */
export function PilotPanes(props: Props) {
	const root = usePilotLayoutStore(state => state.layout.root);
	const single = root.type === "pane";
	return <div className="pilot-panes">{<NodeView node={root} single={single} {...props} />}</div>;
}

function NodeView({ node, single, ...props }: Props & { node: PilotNode; single: boolean }) {
	const resize = usePilotLayoutStore(state => state.resize);
	if (node.type === "pane") return <PaneView pane={node} single={single} {...props} />;
	const sizes = node.sizes;
	return <ResizablePanelGroup orientation={node.dir === "row" ? "horizontal" : "vertical"} id={node.id}
		defaultLayout={sizes ? Object.fromEntries(node.children.map((child, index) => [child.id, sizes[index]])) : undefined}
		onLayoutChanged={layout => {
			const next = node.children.map(child => layout[child.id]);
			if (next.every(size => typeof size === "number" && size > 0)) resize(node.id, next);
		}}>
		{node.children.map((child, index) => <Fragment key={child.id}>
			{index > 0 && <ResizableHandle />}
			<ResizablePanel id={child.id} minSize="200px"><NodeView node={child} single={single} {...props} /></ResizablePanel>
		</Fragment>)}
	</ResizablePanelGroup>;
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
	return <Tooltip>
		<TooltipTrigger asChild>
			<Button type="button" variant="quiet" size="icon-xs" aria-label={label} onClick={onClick}>{children}</Button>
		</TooltipTrigger>
		<TooltipContent>{label}</TooltipContent>
	</Tooltip>;
}

function TabIcon({ tab }: { tab: PilotTab }) {
	const Icon = tab.kind === "tasks" ? FolderTree : tab.kind === "memory" ? BookOpen : tab.kind === "chat" ? MessageSquare : tab.kind === "terminal" ? SquareTerminal : MessageSquarePlus;
	return <Icon width={14} height={14} aria-hidden />;
}

/** The project and role of a chat. The role comes from the task queue, or else from the session kind. */
function ChatMeta({ tab, info }: { tab: Extract<PilotTab, { kind: "chat" }>; info: PilotTabInfo }) {
	const { data } = useQueueRoles(tab.project);
	const label = useRoleLabel();
	const role = chatRole(queueRoleOf(data, tab.session, tab.host), info.session ?? { id: tab.session } as WorkspaceSession);
	return <small className="pilot-tab-meta" data-role={role}>{info.projectName} · {label(role)}</small>;
}

/** The keyboard way to do what a drag does. A context menu key or Shift+F10 opens it on a tab. */
function TabMenu({ pane, tab }: { pane: PilotPane; tab: PilotTab }) {
	const { t } = useTranslation();
	const layout = usePilotLayoutStore(state => state.layout);
	const { drop, moveBy } = usePilotLayoutStore.getState();
	const key = tabKey(tab);
	const at = pane.tabs.findIndex(item => tabKey(item) === key);
	const others = allPanes(layout.root).map((item, index) => ({ item, index })).filter(({ item }) => item.id !== pane.id);
	return <ContextMenuContent>
		<ContextMenuItem disabled={at <= 0} onSelect={() => moveBy(pane.id, key, -1)}>{t("pilot.panes.moveLeft")}</ContextMenuItem>
		<ContextMenuItem disabled={at < 0 || at >= pane.tabs.length - 1} onSelect={() => moveBy(pane.id, key, 1)}>{t("pilot.panes.moveRight")}</ContextMenuItem>
		{pane.tabs.length > 1 && <>
			<ContextMenuSeparator />
			<ContextMenuItem onSelect={() => drop(tab, { pane: pane.id, zone: "right" })}>{t("pilot.panes.moveSplitRight")}</ContextMenuItem>
			<ContextMenuItem onSelect={() => drop(tab, { pane: pane.id, zone: "bottom" })}>{t("pilot.panes.moveSplitDown")}</ContextMenuItem>
		</>}
		{!!others.length && <ContextMenuSeparator />}
		{others.map(({ item, index }) => <ContextMenuItem key={item.id} onSelect={() => drop(tab, { pane: item.id, zone: "middle" })}>
			{t("pilot.panes.moveToPane", { n: index + 1 })}</ContextMenuItem>)}
	</ContextMenuContent>;
}

function PaneView({ pane, single, describe, renderTasks, renderMemory, wrap }: Props & { pane: PilotPane; single: boolean }) {
	const { t } = useTranslation();
	const rowDrop = useTabRowDrop(pane.id, pane.tabs.length);
	const focused = usePilotLayoutStore(state => state.layout.focused === pane.id);
	const { activate, closeTab, closePane, split, focus, reveal } = usePilotLayoutStore.getState();
	const destroyTerminal = useDestroyTerminal();
	const openTerminal = useOpenTerminalTab();
	const current = activeTab(pane);
	const currentInfo = current && describe(current);
	return <section className="pilot-pane" data-focused={focused || undefined}
		// A pointer press or a key inside the pane focuses it. Focus that a view gives
		// itself (for example the new-agent composer) must not move the pane focus.
		onPointerDownCapture={() => focus(pane.id)} onKeyUpCapture={() => focus(pane.id)}>
		<header className="pilot-pane-header">
			<div role="tablist" aria-label={t("pilot.panes.tabs")} className="pilot-pane-tabs" ref={rowDrop.setNodeRef}>
				{pane.tabs.map((tab, index) => {
					const key = tabKey(tab);
					const info = describe(tab);
					const selected = key === (current && tabKey(current));
					return <ContextMenu key={key}><ContextMenuTrigger className="pilot-tab-trigger"><DragTab paneId={pane.id} tab={tab} label={info.title} index={index} className="pilot-pane-tab" data-active={selected || undefined}>
						<Pressable role="tab" aria-selected={selected} data-active={selected} title={info.title} onClick={() => activate(pane.id, key)}>
							<TabIcon tab={tab} />
							<span className="pilot-tab-title">{info.title}</span>
							{tab.kind === "chat" ? <ChatMeta tab={tab} info={info} /> :
								tab.kind === "new" ? <small className="pilot-tab-meta">{info.projectName}</small> : null}
						</Pressable>
						<Button type="button" variant="quiet" size="icon-xs" aria-label={t("pilot.panes.closeTab", { name: info.title })} onClick={() => { destroyTerminal(tab); closeTab(pane.id, key); }}>
							<X width={12} height={12} />
						</Button>
					</DragTab></ContextMenuTrigger><TabMenu pane={pane} tab={tab} /></ContextMenu>;
				})}
			</div>
			{currentInfo?.machine && <span className="pilot-pane-machine">{currentInfo.machine}</span>}
			<IconButton label={t("pilot.terminal.new")} onClick={() => {
				focus(pane.id);
				void openTerminal(current?.project ?? PILOT_PROJECT).then(tab => tab && reveal(tab));
			}}><SquareTerminal width={14} height={14} /></IconButton>
			<IconButton label={t("pilot.panes.splitRight")} onClick={() => split(pane.id, "row")}><Columns2 width={14} height={14} /></IconButton>
			<IconButton label={t("pilot.panes.splitDown")} onClick={() => split(pane.id, "column")}><Rows2 width={14} height={14} /></IconButton>
			{!pane.tabs.length && !single && <IconButton label={t("pilot.panes.closePane")} onClick={() => closePane(pane.id)}><X width={14} height={14} /></IconButton>}
		</header>
		<div className="pilot-pane-body">
			<PaneDropZones paneId={pane.id} />
			{current ? <Fragment key={tabKey(current)}>{wrap(current, current.kind === "tasks" ? renderTasks(current) : current.kind === "memory" ? renderMemory(current) : current.kind === "terminal" ? <PilotTerminal tab={current} /> : <SessionTab tab={current} />)}</Fragment> :
				<p className="pilot-pane-empty">{t("pilot.panes.empty")}</p>}
		</div>
	</section>;
}

/** A chat or the new-agent form, in the same frame that the shell gives a session route. */
function SessionTab({ tab }: { tab: Extract<PilotTab, { kind: "chat" | "new" }> }) {
	const sending = useUiStore(state => state.newChatSending);
	return <CenterPanelShell className="center-panel-shell--session" notifications topbar={tab.kind === "chat" || sending}>
		<div className="relative flex min-h-0 flex-1 flex-col">
			{tab.kind === "chat" && <PilotTasksForPR project={tab.project} session={tab.session} host={tab.host} />}
			<LazyChunkBoundary>
				<Suspense fallback={null}>
					{tab.kind === "chat" ?
						<SessionView key={(tab.host ?? "") + ":" + tab.session} sessionId={tab.session} projectId={tab.project} hostId={tab.host} /> :
						<NewChatPage key={tab.host ?? "local"} projectId={tab.project} hostId={tab.host} />}
				</Suspense>
			</LazyChunkBoundary>
		</div>
	</CenterPanelShell>;
}

type Route = { project?: string | null; session?: string; host?: string; composing: boolean };

/** The tab that the URL names, if the URL names a chat or the new-agent form. */
function routeTab(route: Route, fallbackProject: string): PilotTab | undefined {
	if (route.composing) return { kind: "new", project: route.project || fallbackProject, host: route.host };
	if (route.session) return { kind: "chat", project: route.project || fallbackProject, session: route.session, host: route.host };
	return undefined;
}

/** A Tasks tab and a terminal tab have no URL of their own. They use the root URL. */
function routeMatches(route: Route, tab: PilotTab | undefined): boolean {
	if (!tab || !hasRoute(tab)) return !route.composing && !route.session;
	if (tab.kind === "new") return route.composing && (route.project ?? tab.project) === tab.project && route.host === tab.host;
	return !route.composing && route.session === tab.session && route.host === tab.host;
}

/**
 * Keeps the URL and the focused pane's active tab in agreement. A URL from a
 * link, a notification or the back button shows its chat with the selection
 * rule. A change in the panes moves the URL to the new active tab.
 */
export function usePilotRouteSync(route: Route, enabled: boolean) {
	const navigate = useNavigate();
	const focusedKey = usePilotLayoutStore(state => {
		const tab = activeTab(focusedPane(state.layout));
		return tab ? tabKey(tab) + "\n" + tab.project + "\n" + (hasRoute(tab) ? tab.host ?? "" : "") : "";
	});
	const routeKey = [enabled, route.composing, route.project, route.session, route.host].join("\n");
	const previous = useRef<Route | undefined>(undefined);
	/** The tab of the last URL that this hook asked for. Its arrival is not a link. */
	const requested = useRef<string | undefined>(undefined);

	/** Moves the URL to the active tab of the focused pane. */
	const follow = () => {
		const tab = activeTab(focusedPane(usePilotLayoutStore.getState().layout));
		if (routeMatches(route, tab)) return;
		requested.current = tab && hasRoute(tab) ? tabKey(tab) : undefined;
		if (!tab || !hasRoute(tab)) void navigate({ to: "/" });
		else if (tab.kind === "new") void navigate({ to: "/new", search: { project: tab.project, host: tab.host } });
		else void navigate(sessionNavigateTarget(tab.project, tab.session, tab.host));
	};

	// The URL first, so that a link at start is not replaced by the saved layout.
	useEffect(() => {
		if (!enabled) return;
		const store = usePilotLayoutStore.getState();
		const was = previous.current;
		previous.current = route;
		const current = activeTab(focusedPane(store.layout));
		const tab = routeTab(route, current?.project ?? PILOT_PROJECT);
		const ours = tab && requested.current === tabKey(tab);
		requested.current = undefined;
		if (!tab || routeMatches(route, current)) return;
		// The panes changed again before this URL arrived, for example a close
		// right after a focus. Do not open the tab again. Follow the panes.
		if (ours) return follow();
		// A started agent takes the place of its new-agent form.
		if (tab.kind === "chat" && was?.composing && !findTab(store.layout, tabKey(tab))) store.replace("new", tab);
		else if (tab.kind === "new" && !route.project) store.reveal({ ...tab, project: findTab(store.layout, "new")?.tab.project ?? tab.project });
		else store.reveal(tab);
		// routeKey holds every field of route.
	}, [routeKey]);

	useEffect(() => {
		if (enabled) follow();
		// Runs only when the focused tab changes.
	}, [enabled, focusedKey]);
}

type Known = { projects: ReadonlySet<string>; sessions: (host?: string) => ReadonlySet<string> | undefined };

/**
 * Removes saved tabs for projects and agents that do not exist now. It checks
 * each machine one time, after that machine's list is available. A machine
 * that is offline keeps its chats.
 */
export function usePilotPrune({ localReady, remoteId, remoteReady, known }: { localReady: boolean; remoteId: string; remoteReady: boolean; known: Known }) {
	const checked = useRef(new Set<string>());
	useEffect(() => {
		const ready = (host?: string) => host ? host === remoteId && remoteReady : localReady;
		const pending = [undefined, remoteId].filter(host => ready(host) && !checked.current.has(host ?? ""));
		const checkProjects = localReady && remoteReady && !checked.current.has("projects");
		if (!pending.length && !checkProjects) return;
		const keep = (tab: PilotTab) => {
			if (tab.kind === "chat") {
				if (tab.host && tab.host !== remoteId) return false;
				const sessions = pending.includes(tab.host) ? known.sessions(tab.host) : undefined;
				if (sessions && !sessions.has(tab.session)) return false;
			}
			return !checkProjects || known.projects.has(tab.project);
		};
		for (const host of pending) checked.current.add(host ?? "");
		if (checkProjects) checked.current.add("projects");
		usePilotLayoutStore.getState().prune(keep);
	});
}
