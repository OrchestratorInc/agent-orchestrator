import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, Plug, Settings2 } from "@/components/app-icons";
import { cn } from "@/lib/utils";
import { CLAUDE_CONNECTORS_URL, MCP_SERVER_SOURCES, serverLabel, serverSource, useAgentMcpServers } from "../../hooks/useAgentMcpServers";
import { connectorsApi, sessionConnectorsQueryKey, type SessionConnector } from "../../hooks/useConnectors";
import { ConnectorSignInDialog } from "../settings/ConnectorSignInDialog";
import type { ReadyConnector } from "../../stores/connector-restart-store";
import { useUiStore } from "../../stores/ui-store";
import type { McpServer } from "../../types/conversation";
import { apiErrorMessage } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { Button, buttonVariants } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Switch } from "../ui/switch";
import { CHAT_MENU_CLASS, TRIGGER_CLASS } from "./TurnSettingsBar";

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
	failed: "chat.connectors.failed",
	starting: "chat.connectors.starting",
	loaded: "chat.connectors.loaded",
	connected: "settings.connectors.status.connected",
	added: "chat.connectors.added",
} as const;

const canSignInOwn = (server: McpServer) => server.status === "needs-auth" && server.failureReason !== "signInElsewhere";

function ownRowState(server: McpServer): RowState {
	const state = connectorRowState({ enabled: server.status !== "disabled", status: server.status === "needs-auth" ? "needs_signin" : "connected" }, server);
	return state === "loaded" ? "connected" : state;
}

const ORCHESTRATOR_SERVERS: ReadonlySet<string> = new Set(["ao"]);

function GroupLabel({ text, count }: { text: string; count: number }) {
	return (
		<DropdownMenuLabel className="flex items-center justify-between gap-3">
			<span className="min-w-0 truncate">{text}</span>
			<span className="tabular-nums">{count}</span>
		</DropdownMenuLabel>
	);
}

function RowStateLabel({ state, error }: { state: RowState; error?: string }) {
	const { t } = useTranslation();
	return (
		<span
			className={cn("shrink-0", state === "failed" ? "text-error" : state === "needsSignIn" ? "text-warning" : "text-muted-foreground")}
			title={state === "failed" ? error : undefined}
		>
			{t(stateKeys[state])}
		</span>
	);
}

export function ChatConnectorsMenu({ sessionId, hostId, agentId, agentName, servers, ownSignIn, ownToggle, onSignedIn }: {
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
	const serverCount = servers.length;
	const { refetch } = query;
	useEffect(() => {
		if (serverCount > 0) void refetch({ cancelRefetch: false });
	}, [serverCount, refetch]);
	if (!query.data) return null;
	const connectors = query.data;
	const keys = new Set(connectors.map((connector) => connector.key));
	const inventorySource = new Map(isCodex ? inventory.data?.map((server) => [server.name, server.source]) : []);
	const own = servers.filter((server) => !keys.has(server.name) && !ORCHESTRATOR_SERVERS.has(server.name) && (ownToggle || server.status !== "disabled"))
		.map((server) => ({ ...server, source: inventorySource.get(server.name) ?? serverSource(server.name) }));
	const toggleOwn = (name: string, enabled: boolean) => {
		setToggling((pending) => new Set(pending).add(name));
		connectorsApi.setOwnEnabled(sessionId, name, enabled, hostId)
			.catch((error: unknown) => useUiStore.getState().showGlobalToast(apiErrorMessage(error, t("chat.connectors.toggleFailed", { name: serverLabel({ name, source: serverSource(name) }) })), undefined, { tone: "error" }))
			.finally(() => setToggling((pending) => {
				const next = new Set(pending);
				next.delete(name);
				return next;
			}));
	};
	const total = connectors.length + own.length;
	if (total === 0) return null;
	const reported = new Map(servers.map((server) => [server.name, server]));
	const rows = connectors.map((connector) => ({ connector, report: reported.get(connector.key), state: connectorRowState(connector, reported.get(connector.key)) }));
	const attention = rows.some((row) => row.state === "needsSignIn" || row.state === "failed") || (Boolean(ownSignIn) && own.some(canSignInOwn));
	const ownRefusal = (name: string) => {
		const row = reported.get(name);
		if (row?.status === "failed") return row.error || t("chat.connectors.failed");
		return row?.failureReason === "signInFailed" ? row.error : undefined;
	};
	const label = t("chat.connectors.chip", { count: total });
	const fromOrchestrator = t("chat.connectors.fromOrchestrator");
	const ownGroups = MCP_SERVER_SOURCES
		.map(({ source, title }) => ({ source, text: `${agentName} · ${t(title)}`, group: own.filter((server) => server.source === source) }))
		.filter(({ group }) => group.length > 0);

	return (
		<>
		<DropdownMenu open={open} onOpenChange={setOpen}>
			<DropdownMenuTrigger asChild disabled={isCodex && inventory.isLoading}>
				<Button type="button" variant="ghost" size="sm" className={cn(TRIGGER_CLASS, "px-2")} aria-label={label} title={label} data-chat-connectors>
					<Plug className={cn("size-icon-sm", attention && "text-warning")} aria-hidden="true" />
					<span className="tabular-nums">{total}</span>
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className={cn(CHAT_MENU_CLASS, "min-w-64 max-w-80")}>
				<div className="flex max-h-80 flex-col overflow-y-auto">
					{rows.length > 0 ? (
						<>
							{own.length > 0 ? <GroupLabel text={fromOrchestrator} count={rows.length} /> : null}
							<div role="list" aria-label={own.length > 0 ? fromOrchestrator : label} className="flex flex-col">
								{rows.map(({ connector, report, state }) => (
									<div key={connector.key} role="listitem" className="flex items-start justify-between gap-3 px-2 py-1.5">
										<span className="min-w-0">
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
											<RowStateLabel state={state} error={report?.error} />
										)}
									</div>
								))}
							</div>
						</>
					) : null}
					{rows.length > 0 && own.length > 0 ? <DropdownMenuSeparator /> : null}
					{ownGroups.map(({ source, text, group }) => (
						<Fragment key={source}>
							<GroupLabel text={text} count={group.length} />
							<div role="list" aria-label={text} className="flex flex-col">
								{group.map((server) => {
									const name = serverLabel(server);
									return (
										<div key={server.name} role="listitem" className="flex items-start gap-3 px-2 py-1.5">
											<span className="min-w-0 flex-1 truncate text-foreground" title={server.name}>{name}</span>
											{source === "claude.ai" && server.status === "needs-auth" ? (
												<DropdownMenuItem
													className={cn(buttonVariants({ variant: "secondary", size: "xs" }), "shrink-0 [&_svg]:size-icon-sm")}
													onSelect={() => void aoBridge.app.openExternal(CLAUDE_CONNECTORS_URL)}
												>
													{t("settings.harness.mcp.connectOnClaude")}
													<ExternalLink className="ml-auto" aria-hidden="true" />
												</DropdownMenuItem>
											) : ownSignIn && canSignInOwn(server) ? (
												<Button
													type="button"
													variant="secondary"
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
											) : (
												<RowStateLabel state={ownRowState(server)} error={server.error} />
											)}
											{ownToggle ? (
												<Switch
													className="mt-0.5 shrink-0"
													aria-label={t("chat.connectors.toggle", { name })}
													checked={server.status !== "disabled"}
													disabled={toggling.has(server.name)}
													onCheckedChange={(enabled) => toggleOwn(server.name, enabled)}
												/>
											) : null}
										</div>
									);
								})}
							</div>
						</Fragment>
					))}
				</div>
				{hostId ? null : (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem onSelect={() => useUiStore.getState().openGlobalSettings("connectors", { preserveProject: true })}>
							<Settings2 aria-hidden="true" />
							{t("chat.connectors.manage")}
						</DropdownMenuItem>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
		{signingIn ? (
			<ConnectorSignInDialog
				connector={{ id: signingIn.key, name: signingIn.name, signedIn: false }}
				hostId={hostId}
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
