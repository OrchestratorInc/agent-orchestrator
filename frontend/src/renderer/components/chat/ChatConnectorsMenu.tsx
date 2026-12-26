import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useState, type ComponentProps, type ReactNode } from "react";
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
import { connectorWebsite } from "../settings/connectorWebsite";
import { preloadLinkFavicon } from "../../lib/link-preload";
import { ProviderMark } from "./ProviderMark";
import { ConnectorSignInDialog } from "../settings/ConnectorSignInDialog";
import type { ReadyConnector } from "../../stores/connector-restart-store";
import { useUiStore } from "../../stores/ui-store";
import type { McpServer } from "../../types/conversation";
import { apiErrorMessage } from "../../lib/api-client";
import { PageTopbarActions } from "../PageTopbar";
import { Button } from "../ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuSwitchItem,
	DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Pressable } from "../ui/pressable";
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

/** The site to look an icon up on; none for a server that has a bundled mark. */
function iconWebsite(name: string, address?: string) {
	const id = name.trim().toLowerCase();
	if (id === "github" || id === "claude docs" || Object.hasOwn(connectorIconPaths, id)) return undefined;
	return connectorWebsite(name, address);
}

function ChatConnectorIcon({ name, address }: { name: string; address?: string }) {
	const id = name.trim().toLowerCase();
	if (id === "github") return <GitHubIcon className="size-icon-sm shrink-0" />;
	if (id === "claude docs") return <ProviderMark provider="claude" className="size-icon-sm" />;
	return <ConnectorIcon presetId={Object.hasOwn(connectorIconPaths, id) ? id : undefined} name={name} address={address} className="size-icon-sm" />;
}

function failureLabelKey(server?: McpServer) {
	if (server?.status === "cancelled" || server?.failureReason === "cancelled_by_client") return "inspector.review.cancelled";
	const error = server?.error ?? "";
	if (server?.failureReason === "startup_timeout" || /\b(?:timed? out|timeout|ETIMEDOUT|deadline exceeded)\b/i.test(error)) return "scriptRun.stepStatus.timedOut";
	if (/\b(?:spawn .+ ENOENT|command not found|executable file not found)\b/i.test(error)) return "chat.connectors.commandNotFound";
	if (/\b(?:ECONNREFUSED|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|connection refused|no such host)\b/i.test(error)) return "settings.cloudCustomModels.status.unreachable";
	return stateKeys.failed;
}

/**
 * One server: its icon and name, then what it is or what a click does. A failure
 * with a message opens it beside the menu; a row with nothing to do leaves the
 * menu open.
 */
function ServerRow({ name, address, label, value, error, fullscreenSurface, onSelect, ...props }: {
	name: string;
	address?: string;
	/** The name shown, when it differs from the one that picks the icon. */
	label: string;
	value: ReactNode;
	error?: string;
	fullscreenSurface?: HTMLElement | null;
} & Omit<ComponentProps<typeof DropdownMenuItem>, "onSelect"> & { onSelect?: () => void }) {
	const content = (
		<>
			<ChatConnectorIcon name={name} address={address} />
			<span className="min-w-0 flex-1 truncate">{label}</span>
			<span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">{value}</span>
		</>
	);
	if (error) {
		return (
			<DropdownMenuSub>
				<DropdownMenuSubTrigger textValue={label} title={error}>{content}</DropdownMenuSubTrigger>
				<DropdownMenuSubContent portalContainer={fullscreenSurface} className="max-w-64">
					<div className="max-h-48 overflow-y-auto px-2 py-1.5 text-xs wrap-anywhere">{error}</div>
				</DropdownMenuSubContent>
			</DropdownMenuSub>
		);
	}
	return (
		<DropdownMenuItem {...props} textValue={label} onSelect={onSelect ?? ((event) => event.preventDefault())}>
			{content}
		</DropdownMenuItem>
	);
}

function SignInValue() {
	const { t } = useTranslation();
	// Drawn as a button but not one: the whole row is the action. The negative
	// margin keeps its 24px from growing the 28px row.
	return (
		<Button asChild variant="primary" size="xs" className="-my-0.5">
			<span>{t("settings.connectors.signIn")}</span>
		</Button>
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
	// Look site icons up before the menu opens, so rows do not change under the pointer.
	const websites = [
		...(query.data ?? []).map((connector) => iconWebsite(connector.name, connector.origin)),
		...servers.map((server) => iconWebsite(serverDisplayName(server.name), server.origin ?? inventory.data?.find(({ name }) => name === server.name)?.target)),
	].filter(Boolean).join(" ");
	useEffect(() => {
		for (const website of websites.split(" ")) if (website) preloadLinkFavicon(website);
	}, [websites]);
	// Tells the Quick Details slot there is no row to wait for, so it stops holding the height.
	const noRow = quickDetailsContainer ? createPortal(<span hidden />, quickDetailsContainer) : null;
	if (!query.data) return query.isError ? noRow : null;
	const connectors = query.data;
	const keys = new Set(connectors.map((connector) => connector.key));
	const own = servers.filter((server) => !keys.has(server.name) && !ORCHESTRATOR_SERVERS.has(server.name) && (ownToggle || server.status !== "disabled"));
	const inventorySource = new Map(isCodex ? inventory.data?.map((server) => [server.name, server.source]) : []);
	// Codex's live report carries no address, but its inventory lists each server's target.
	const inventoryTarget = new Map(isCodex ? inventory.data?.map((server) => [server.name, server.target]) : []);
	const ownAddress = (server: McpServer) => server.origin ?? inventoryTarget.get(server.name);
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
		...own.filter((server) => server.status === "ready").map((server) => ({ key: server.name, name: serverDisplayName(server.name), origin: ownAddress(server) })),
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
			title: t(title),
			text: `${agentName} · ${t(title)}`,
			group: own.filter((server) => (inventorySource.get(server.name) ?? serverSource(server.name)) === source),
		}))
		.filter(({ group }) => group.length > 0);
	const ownHeadings = rows.length > 0 || ownGroups.length > 1;

	return (
		<>
		<DropdownMenu open={open} onOpenChange={setOpen}>
			{quickDetailsContainer ? createPortal(
				<DropdownMenuTrigger asChild disabled={inventoryLoading}>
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
								{connected.slice(0, 3).map(({ key, name, origin }) => <ChatConnectorIcon key={key} name={name} address={origin} />)}
								{connected.length > 3 ? <span className="text-xs tabular-nums text-muted-foreground">+{connected.length - 3}</span> : null}
							</span>
						) : null}
					</Pressable>
				</DropdownMenuTrigger>,
				quickDetailsContainer,
			) : (
				<PageTopbarActions>
					<DropdownMenuTrigger asChild disabled={inventoryLoading}>
						<Button type="button" variant="quiet" size="sm" aria-label={label} title={label} data-chat-connectors>
							<Plug className={cn("size-icon-md", headerAttention && "text-warning")} aria-hidden="true" />
							<span className="tabular-nums">{total}</span>
						</Button>
					</DropdownMenuTrigger>
				</PageTopbarActions>
			)}
			<DropdownMenuContent
				portalContainer={fullscreenSurface}
				aria-label={label}
				align="end"
				collisionPadding={8}
				className="menu-keeps-icons w-64 max-h-(--radix-dropdown-menu-content-available-height)! overflow-y-auto!"
			>
				{rows.length > 0 ? (
					<DropdownMenuGroup aria-label={own.length > 0 ? fromOrchestrator : label}>
						{own.length > 0 ? <DropdownMenuLabel>{t("shell.orchestrator")}</DropdownMenuLabel> : null}
						{rows.map(({ connector, report, state }) => {
							const signIn = state === "needsSignIn" && connector.auth === "oauth";
							const calls = connector.calls > 0 ? t("chat.connectors.calls", { count: connector.calls }) : "";
							const usage = connector.transport === "stdio"
								? t("settings.connectors.dialog.tabCommand")
								: calls
									? [calls, connector.lastTool].filter(Boolean).join(" · ")
									: t("chat.connectors.noCalls");
							return (
								<ServerRow
									key={connector.key}
									name={connector.name}
									label={connector.name}
									address={connector.origin}
									title={`${connector.name} · ${usage}`}
									disabled={signIn && blocked}
									aria-label={signIn ? t("chat.connectors.signIn", { name: connector.name }) : undefined}
									onSelect={signIn ? () => setSigningIn(connector) : undefined}
									error={state === "failed" ? report?.error?.trim() || report?.failureReason : undefined}
									fullscreenSurface={fullscreenSurface}
									value={signIn ? <SignInValue /> : state === "loaded" && calls ? calls : t(state === "failed" ? failureLabelKey(report) : stateKeys[state])}
								/>
							);
						})}
					</DropdownMenuGroup>
				) : null}
				{ownGroups.map(({ title, text, group }, index) => (
					<Fragment key={text}>
						{index > 0 || rows.length > 0 ? <DropdownMenuSeparator /> : null}
						<DropdownMenuGroup aria-label={text}>
							{ownHeadings ? <DropdownMenuLabel>{title}</DropdownMenuLabel> : null}
							{group.map((server) => {
								const name = ownServerName(server, own);
								const state = ownServerState(server);
								const elsewhere = state === "needsSignIn" && server.failureReason === "signInElsewhere" && /^claude\.ai /i.test(server.name);
								const signInHere = !elsewhere && Boolean(ownSignIn) && canSignInOwn(server);
								const icon = serverDisplayName(server.name);
								if (!elsewhere && !signInHere && ownToggle && (state === "connected" || state === "off" || state === "starting")) {
									return (
										<DropdownMenuSwitchItem
											key={server.name}
											title={server.name}
											textValue={name}
											aria-label={t("chat.connectors.toggle", { name })}
											checked={state !== "off"}
											disabled={blocked || toggling.has(server.name)}
											onSelect={() => toggleOwn(server.name, state === "off")}
										>
											<ChatConnectorIcon name={icon} address={ownAddress(server)} />
											<span className="min-w-0 flex-1 truncate">{name}</span>
										</DropdownMenuSwitchItem>
									);
								}
								return (
									<ServerRow
										key={server.name}
										name={icon}
										label={name}
										address={ownAddress(server)}
										title={elsewhere ? t("settings.harness.mcp.connectOnClaude") : server.name}
										disabled={(elsewhere || signInHere) && blocked}
										aria-label={elsewhere ? t("settings.harness.mcp.connectOnClaude") : signInHere ? t("chat.connectors.signIn", { name }) : undefined}
										onSelect={elsewhere
											? () => void Promise.resolve()
												.then(() => aoBridge.app.openExternal("https://claude.ai/settings/connectors"))
												.catch(() => useUiStore.getState().showGlobalToast(t("report.linkFailed"), undefined, { tone: "error" }))
											: signInHere ? () => setSigningIn({ key: server.name, name, own: true }) : undefined}
										error={state === "failed" ? server.error?.trim() || server.failureReason : undefined}
										fullscreenSurface={fullscreenSurface}
										value={elsewhere || signInHere ? <SignInValue /> : t(state === "failed" ? failureLabelKey(server) : stateKeys[state])}
									/>
								);
							})}
						</DropdownMenuGroup>
					</Fragment>
				))}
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
