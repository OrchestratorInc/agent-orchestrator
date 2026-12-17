import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Plug, Settings2 } from "@/components/app-icons";
import { cn } from "@/lib/utils";
import { MCP_SERVER_SOURCES, useAgentMcpServers } from "../../hooks/useAgentMcpServers";
import { connectorsApi, sessionConnectorsQueryKey, type SessionConnector } from "../../hooks/useConnectors";
import { GitHubIcon } from "../GitHubIcon";
import { ConnectorIcon } from "../settings/ConnectorIcon";
import { connectorPresets } from "../settings/connectorCatalog";
import { connectorIconPaths } from "../settings/connectorIcons";
import { ProviderMark } from "./ProviderMark";
import { ConnectorSignInDialog } from "../settings/ConnectorSignInDialog";
import type { ReadyConnector } from "../../stores/connector-restart-store";
import { useUiStore } from "../../stores/ui-store";
import type { McpServer } from "../../types/conversation";
import { apiErrorMessage } from "../../lib/api-client";
import { PageTopbarActions } from "../PageTopbar";
import { Button } from "../ui/button";
import { actionMenuLabelClass } from "../ui/menu-styles";
import { Separator } from "../ui/separator";
import { Pressable } from "../ui/pressable";
import { Switch } from "../ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { aoBridge } from "../../lib/bridge";

type RowState = "off" | "needsSignIn" | "failed" | "starting" | "loaded" | "connected" | "added";

export function connectorRowState(connector: Pick<SessionConnector, "enabled" | "status">, reported?: Pick<McpServer, "status">): RowState {
	if (!connector.enabled) return "off";
	if (connector.status === "needs_signin") return "needsSignIn";
	if (reported?.status === "failed" || reported?.status === "cancelled") return "failed";
	if (reported?.status === "starting") return "starting";
	return reported?.status === "ready" ? "loaded" : "added";
}

const stateKeys = {
	off: "settings.connectors.status.off",
	needsSignIn: "settings.connectors.status.needsSignIn",
	failed: "devices.notConnected",
	starting: "chat.connectors.starting",
	loaded: "chat.connectors.loaded",
	connected: "settings.connectors.status.connected",
	added: "chat.connectors.added",
} as const;

function ownServerState(server: McpServer): RowState {
	const state = connectorRowState({
		enabled: server.status !== "disabled",
		status: server.status === "needs-auth" ? "needs_signin" : "connected",
	}, server);
	return state === "loaded" ? "connected" : state;
}

function serverSource(name: string) {
	if (name.startsWith("plugin:")) return "plugin";
	return name.startsWith("claude.ai ") ? "claude.ai" : "user";
}

const canSignInOwn = (server: McpServer) => server.status === "needs-auth" && server.failureReason !== "signInElsewhere";

const ORCHESTRATOR_SERVERS: ReadonlySet<string> = new Set(["ao"]);

const connectorNames = new Map<string, string>([
	...connectorPresets.map(({ id, name }) => [id, name] as const),
	["github", "GitHub"],
	["nba", "NBA"],
	["claude docs", "Claude Docs"],
]);

function serverDisplayName(raw: string) {
	const name = raw.replace(/^(?:claude\.ai\s+|plugin:[^:]+:)/i, "").trim() || raw;
	const known = connectorNames.get(name.toLowerCase());
	if (known) return known;
	if (name !== name.toLowerCase()) return name;
	return name.replace(/[-_]+/g, " ").replace(/(^|\s)\p{Ll}/gu, (start) => start.toUpperCase()).trim() || name;
}

/** Names where a server comes from when two of them would otherwise read the same. */
function ownServerName(server: McpServer, all: readonly McpServer[]) {
	const name = serverDisplayName(server.name);
	if (!all.some((other) => other.name !== server.name && serverDisplayName(other.name) === name)) return name;
	const source = /^(?:(claude\.ai)\s+|plugin:([^:]+):)/i.exec(server.name);
	return source ? `${name} (${source[1] ?? source[2]})` : server.name;
}

function ChatConnectorIcon({ name }: { name: string }) {
	const id = name.trim().toLowerCase();
	if (id === "github") return <GitHubIcon className="size-icon-sm shrink-0" />;
	if (id === "claude docs") return <ProviderMark provider="claude" className="size-icon-sm" />;
	return <ConnectorIcon presetId={Object.hasOwn(connectorIconPaths, id) ? id : undefined} name={name} className="size-icon-sm" />;
}

function GroupLabel({ text, count }: { text: string; count: number }) {
	return (
		<div className={cn(actionMenuLabelClass, "flex items-center justify-between gap-3")}>
			<span className="min-w-0 truncate">{text}</span>
			<span className="tabular-nums">{count}</span>
		</div>
	);
}

function failureLabelKey(server?: McpServer) {
	if (server?.status === "cancelled" || server?.failureReason === "cancelled_by_client") return "inspector.review.cancelled";
	const error = server?.error ?? "";
	if (server?.failureReason === "startup_timeout" || /\b(?:timed? out|timeout|ETIMEDOUT|deadline exceeded)\b/i.test(error)) return "scriptRun.stepStatus.timedOut";
	if (/\b(?:spawn .+ ENOENT|command not found|executable file not found)\b/i.test(error)) return "chat.connectors.commandNotFound";
	if (/\b(?:ECONNREFUSED|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|connection refused|no such host)\b/i.test(error)) return "settings.cloudCustomModels.status.unreachable";
	return stateKeys.failed;
}

function RowStateLabel({ state, server, fullscreenSurface }: { state: RowState; server?: McpServer; fullscreenSurface?: HTMLElement | null }) {
	const { t } = useTranslation();
	const label = t(state === "failed" ? failureLabelKey(server) : stateKeys[state]);
	const error = server?.error?.trim() || server?.failureReason;
	if (state !== "failed" || !error) return <span className="max-w-36 truncate px-2 text-xs text-muted-foreground" title={label}>{label}</span>;
	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button type="button" variant="quiet" size="xs" className="max-w-36" title={error}>
					<span className="truncate">{label}</span>
				</Button>
			</PopoverTrigger>
			<PopoverContent portalContainer={fullscreenSurface} align="end">
				<div className="max-h-48 max-w-64 overflow-y-auto p-3 text-xs wrap-anywhere">{error}</div>
			</PopoverContent>
		</Popover>
	);
}

export function ChatConnectorsMenu({ fullscreenSurface, blocked, quickDetailsContainer, sessionId, hostId, agentId, agentName, servers, ownSignIn, ownToggle, onSignedIn }: {
	fullscreenSurface?: HTMLElement | null;
	blocked?: boolean;
	quickDetailsContainer?: HTMLDivElement | null;
	sessionId: string;
	hostId?: string;
	agentId?: string;
	agentName: string;
	servers: readonly McpServer[];
	ownSignIn?: boolean;
	ownToggle?: boolean;
	onSignedIn?: (connector: ReadyConnector) => void;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const [signingIn, setSigningIn] = useState<{ key: string; name: string; own?: boolean } | null>(null);
	const [toggling, setToggling] = useState<ReadonlySet<string>>(new Set());
	const query = useQuery({
		queryKey: sessionConnectorsQueryKey(sessionId, hostId),
		queryFn: () => connectorsApi.forSession(sessionId, hostId),
		refetchInterval: open ? 3000 : false,
		staleTime: 30_000,
	});
	const isCodex = agentId === "codex";
	const inventory = useAgentMcpServers("codex", hostId, { enabled: isCodex, retry: false });
	const inventoryLoading = isCodex && inventory.isLoading;
	const serverCount = servers.length;
	const { refetch } = query;
	useEffect(() => {
		if (serverCount > 0) void refetch({ cancelRefetch: false });
	}, [serverCount, refetch]);
	// Tells the Quick Details slot there is no row to wait for, so it stops holding the height.
	const noRow = quickDetailsContainer ? createPortal(<span hidden />, quickDetailsContainer) : null;
	if (!query.data) return query.isError ? noRow : null;
	const connectors = query.data;
	const keys = new Set(connectors.map((connector) => connector.key));
	const own = servers.filter((server) => !keys.has(server.name) && !ORCHESTRATOR_SERVERS.has(server.name) && (ownToggle || server.status !== "disabled"));
	const inventorySource = new Map(isCodex ? inventory.data?.map((server) => [server.name, server.source]) : []);
	const toggleOwn = (name: string, enabled: boolean) => {
		setToggling((pending) => new Set(pending).add(name));
		connectorsApi.setOwnEnabled(sessionId, name, enabled, hostId)
			.catch((error: unknown) => useUiStore.getState().showGlobalToast(apiErrorMessage(error, t("chat.connectors.toggleFailed", { name })), undefined, { tone: "error" }))
			.finally(() => setToggling((pending) => {
				const next = new Set(pending);
				next.delete(name);
				return next;
			}));
	};
	const total = connectors.length + own.length;
	if (total === 0) return noRow;
	const reported = new Map(servers.map((server) => [server.name, server]));
	const rows = connectors.map((connector) => ({ connector, report: reported.get(connector.key), state: connectorRowState(connector, reported.get(connector.key)) }));
	const connected = [
		...rows.filter(({ state }) => state === "loaded").map(({ connector }) => connector),
		...own.filter((server) => server.status === "ready").map((server) => ({ key: server.name, name: serverDisplayName(server.name) })),
	];
	const needsAttention = (state: RowState) => state === "needsSignIn" || state === "failed";
	const managedAttention = rows.some(({ state }) => needsAttention(state));
	const sidebarAttention = managedAttention || own.some((server) => needsAttention(ownServerState(server)));
	const headerAttention = managedAttention || (Boolean(ownSignIn) && own.some(canSignInOwn));
	const ownRefusal = (name: string) => {
		const row = reported.get(name);
		if (row?.status === "failed") return row.error || t("chat.connectors.failed");
		return row?.failureReason === "signInFailed" ? row.error : undefined;
	};
	const label = t("chat.connectors.chip", { count: total });
	// Until the agent reports its servers, "0 connected" would claim more than is known.
	const summary = servers.length > 0 ? t("chat.connectors.connectedCount", { count: connected.length }) : label;
	const sidebarLabel = [...new Set([label, summary]), ...connected.map(({ name }) => name), sidebarAttention && t("shell.activityAttention")].filter(Boolean).join(" · ");
	const fromOrchestrator = t("chat.connectors.fromOrchestrator");
	const ownGroups = MCP_SERVER_SOURCES
		.map(({ source, title }) => ({
			text: `${agentName} · ${t(title)}`,
			group: own.filter((server) => (inventorySource.get(server.name) ?? serverSource(server.name)) === source),
		}))
		.filter(({ group }) => group.length > 0);
	const ownHeadings = rows.length > 0 || ownGroups.length > 1;

	return (
		<>
		<Popover open={open} onOpenChange={setOpen}>
			{quickDetailsContainer ? createPortal(
				<PopoverTrigger asChild disabled={inventoryLoading}>
					<Pressable
						aria-label={sidebarLabel}
						title={sidebarLabel}
						data-chat-connectors=""
						data-quick-details-row=""
						className="group flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-ring/60 data-[state=open]:bg-interactive-hover"
					>
						<span className="flex min-w-0 items-center gap-2">
							<Plug aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />
							<span className="truncate font-medium">{summary}</span>
							{sidebarAttention ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-caution" /> : null}
						</span>
						{connected.length > 0 ? (
							<span className="flex shrink-0 items-center gap-2" aria-hidden="true">
								{connected.slice(0, 3).map(({ key, name }) => <ChatConnectorIcon key={key} name={name} />)}
								{connected.length > 3 ? <span className="text-xs tabular-nums text-muted-foreground">+{connected.length - 3}</span> : null}
							</span>
						) : null}
					</Pressable>
				</PopoverTrigger>,
				quickDetailsContainer,
			) : (
				<PageTopbarActions>
					<PopoverTrigger asChild disabled={inventoryLoading}>
						<Button type="button" variant="quiet" size="sm" aria-label={label} title={label} data-chat-connectors>
							<Plug className={cn("size-icon-md", headerAttention && "text-warning")} aria-hidden="true" />
							<span className="tabular-nums">{total}</span>
						</Button>
					</PopoverTrigger>
				</PageTopbarActions>
			)}
			<PopoverContent portalContainer={fullscreenSurface} aria-label={label} align="end" className="min-w-64 max-w-80 overflow-hidden">
				<div className="flex flex-col gap-px p-1 text-xs">
					<div className="flex max-h-80 flex-col overflow-y-auto">
						{rows.length > 0 ? (
							<>
								{own.length > 0 ? <GroupLabel text={t("shell.orchestrator")} count={rows.length} /> : null}
								<div role="list" aria-label={own.length > 0 ? fromOrchestrator : label} className="flex flex-col">
									{rows.map(({ connector, report, state }) => (
										<div key={connector.key} role="listitem" className="flex items-center gap-2 px-2 py-1.5">
											<ChatConnectorIcon name={connector.name} />
											<span className="min-w-0 flex-1" title={connector.name}>
												<span className="block truncate text-foreground">{connector.name}</span>
												<span className="block truncate text-muted-foreground">
													{connector.transport === "stdio"
														? t("settings.connectors.dialog.tabCommand")
														: connector.calls > 0
															? `${t("chat.connectors.calls", { count: connector.calls })}${connector.lastTool ? ` · ${connector.lastTool}` : ""}`
															: t("chat.connectors.noCalls")}
												</span>
											</span>
											{state === "needsSignIn" && connector.auth === "oauth" ? (
												<Button
													type="button"
													variant="secondary"
													disabled={blocked}
													size="xs"
													className="shrink-0"
													aria-label={t("chat.connectors.signIn", { name: connector.name })}
													onClick={() => {
														setOpen(false);
														setSigningIn(connector);
													}}
												>
													{t("settings.connectors.signIn")}
												</Button>
											) : (
												<RowStateLabel fullscreenSurface={fullscreenSurface} state={state} server={report} />
											)}
										</div>
									))}
								</div>
							</>
						) : null}
						{rows.length > 0 && own.length > 0 ? <Separator className="my-1" /> : null}
						{ownGroups.map(({ text, group }) => (
							<Fragment key={text}>
								{ownHeadings ? <GroupLabel text={text} count={group.length} /> : null}
								<div role="list" aria-label={text} className="flex flex-col">
									{group.map((server) => {
										const name = ownServerName(server, own);
										const state = ownServerState(server);
										return (
											<div key={server.name} role="listitem" className="flex min-h-8 items-center gap-2 px-2 py-1">
												<ChatConnectorIcon name={serverDisplayName(server.name)} />
												<span className="min-w-0 flex-1 truncate text-foreground" title={server.name}>{name}</span>
												{state === "needsSignIn" && server.failureReason === "signInElsewhere" && /^claude\.ai /i.test(server.name) ? (
													<Button
														type="button"
														variant="secondary"
														disabled={blocked}
														size="xs"
														className="shrink-0"
														title={t("settings.harness.mcp.connectOnClaude")}
														aria-label={t("settings.harness.mcp.connectOnClaude")}
														onClick={() => {
															void Promise.resolve()
																.then(() => aoBridge.app.openExternal("https://claude.ai/settings/connectors"))
																.then(() => setOpen(false))
																.catch(() => useUiStore.getState().showGlobalToast(t("report.linkFailed"), undefined, { tone: "error" }));
														}}
													>
														{t("settings.connectors.signIn")}
													</Button>
												) : ownSignIn && canSignInOwn(server) ? (
													<Button
														type="button"
														variant="secondary"
														disabled={blocked}
														size="xs"
														className="shrink-0"
														aria-label={t("chat.connectors.signIn", { name })}
														onClick={() => {
															setOpen(false);
															setSigningIn({ key: server.name, name, own: true });
														}}
													>
														{t("settings.connectors.signIn")}
													</Button>
												) : ownToggle && (state === "connected" || state === "off" || state === "starting") ? (
													<>
														<span className="sr-only">{t(stateKeys[state])}</span>
														<Switch
															aria-label={t("chat.connectors.toggle", { name })}
															checked={state !== "off"}
															disabled={blocked || toggling.has(server.name)}
															onCheckedChange={(enabled) => toggleOwn(server.name, enabled)}
														/>
													</>
												) : (
													<RowStateLabel fullscreenSurface={fullscreenSurface} state={state} server={server} />
												)}
											</div>
										);
									})}
								</div>
							</Fragment>
						))}
					</div>
					{hostId ? null : (
						<>
							<Separator className="my-1" />
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="justify-start"
								onClick={() => {
									setOpen(false);
									useUiStore.getState().openGlobalSettings("connectors", { preserveProject: true });
								}}
							>
								<Settings2 className="size-icon-sm" aria-hidden="true" />
								{t("chat.connectors.manage")}
							</Button>
						</>
					)}
				</div>
			</PopoverContent>
		</Popover>
		{signingIn ? (
			<ConnectorSignInDialog
				connector={{ id: signingIn.key, name: signingIn.name, signedIn: false }}
				hostId={hostId}
				blocked={blocked}
				portalContainer={fullscreenSurface}
				own={signingIn.own ? { sessionId, ready: reported.get(signingIn.key)?.status === "ready", refused: ownRefusal(signingIn.key) } : undefined}
				onClose={(signedIn) => {
					setSigningIn(null);
					void refetch();
					if (signedIn && !signingIn.own && reported.get(signingIn.key)?.status !== "ready") onSignedIn?.({ key: signingIn.key, name: signingIn.name });
				}}
			/>
		) : null}
		</>
	);
}
