import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight, Plug, Settings2 } from "@/components/app-icons";
import { cn } from "@/lib/utils";
import { connectorsApi, sessionConnectorsQueryKey, type SessionConnector } from "../../hooks/useConnectors";
import { ConnectorSignInDialog } from "../settings/ConnectorSignInDialog";
import type { ReadyConnector } from "../../stores/connector-restart-store";
import { useUiStore } from "../../stores/ui-store";
import type { McpServer } from "../../types/conversation";
import { apiErrorMessage } from "../../lib/api-client";
import { Button } from "../ui/button";
import { DropdownMenuSeparator } from "../ui/dropdown-menu";
import { OptionMenuItem, OptionMenuLabel } from "../ui/option-menu";
import { Switch } from "../ui/switch";

type RowState = "off" | "needsSignIn" | "failed" | "starting" | "loaded" | "added";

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
	added: "chat.connectors.added",
} as const;

const canSignInOwn = (server: McpServer) => server.status === "needs-auth" && server.failureReason !== "signInElsewhere";

const ORCHESTRATOR_SERVERS: ReadonlySet<string> = new Set(["ao"]);

function GroupLabel({ text, count }: { text: string; count: number }) {
	return (
		<OptionMenuLabel className="flex items-center justify-between gap-3">
			<span className="min-w-0 truncate">{text}</span>
			<span className="tabular-nums">{count}</span>
		</OptionMenuLabel>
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

type SignInTarget = { key: string; name: string; own?: boolean };

/**
 * Moves focus to a menu row once it is shown. Switching the + menu's view
 * unmounts the focused row, and without this the keys stop moving through the
 * menu.
 */
function useFocusOnMount(on = true) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!on) return;
		const frame = requestAnimationFrame(() => ref.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [on]);
	return ref;
}
type ConnectorRow = { connector: SessionConnector; report?: McpServer; state: RowState };

/**
 * A chat's connectors, read once for the composer's + menu: its Connectors row
 * (ConnectorsMenuEntry), the list it opens in place (ConnectorsMenuPanel), and
 * what needs the user, if anything (the + button gets a warning dot on its corner and
 * names it in its tooltip).
 */
export type ChatConnectors = {
	hostId?: string;
	label: string;
	/** Why a connector needs the user ("Needs sign-in" or "Failed"), when one does. */
	attention?: string;
	rows: readonly ConnectorRow[];
	own: readonly McpServer[];
	fromOrchestrator: string;
	fromAgent: string;
	ownSignIn: boolean;
	ownToggle: boolean;
	toggling: ReadonlySet<string>;
	toggleOwn: (name: string, enabled: boolean) => void;
	signIn: (target: SignInTarget) => void;
	/** Polls the list while it is shown, so states settle as the agent reports them. */
	watch: (on: boolean) => void;
};

/**
 * Reads the chat's connectors. `connectors` is undefined until they are known,
 * and for a chat without any. `dialog` is the sign-in dialog: it is rendered
 * outside the + menu, which closes when a sign-in starts. It is keyed, so a
 * parent that renders it beside each of its states keeps one dialog open.
 */
export function useChatConnectors({ enabled = true, sessionId, hostId, agentName, servers, ownSignIn = false, ownToggle = false, onSignedIn }: {
	enabled?: boolean;
	sessionId: string;
	hostId?: string;
	agentName: string;
	servers: readonly McpServer[];
	ownSignIn?: boolean;
	ownToggle?: boolean;
	onSignedIn?: (connector: ReadyConnector) => void;
}): { connectors?: ChatConnectors; dialog: ReactNode } {
	const { t } = useTranslation();
	const [watching, setWatching] = useState(false);
	const [signingIn, setSigningIn] = useState<SignInTarget | null>(null);
	const [toggling, setToggling] = useState<ReadonlySet<string>>(new Set());
	const query = useQuery({
		queryKey: sessionConnectorsQueryKey(sessionId, hostId),
		queryFn: () => connectorsApi.forSession(sessionId, hostId),
		enabled,
		refetchInterval: watching ? 3000 : false,
		staleTime: 30_000,
	});
	const serverCount = servers.length;
	const { refetch, data } = query;
	useEffect(() => {
		if (enabled && serverCount > 0) void refetch({ cancelRefetch: false });
	}, [enabled, serverCount, refetch]);
	const toggleOwn = useCallback((name: string, on: boolean) => {
		setToggling((pending) => new Set(pending).add(name));
		connectorsApi.setOwnEnabled(sessionId, name, on, hostId)
			.catch((error: unknown) => useUiStore.getState().showGlobalToast(apiErrorMessage(error, t("chat.connectors.toggleFailed", { name })), undefined, { tone: "error" }))
			.finally(() => setToggling((pending) => {
				const next = new Set(pending);
				next.delete(name);
				return next;
			}));
	}, [hostId, sessionId, t]);
	const reported = useMemo(() => new Map(servers.map((server) => [server.name, server])), [servers]);
	const connectors = useMemo((): ChatConnectors | undefined => {
		if (!enabled || !data) return undefined;
		const keys = new Set(data.map((connector) => connector.key));
		const own = servers.filter((server) => !keys.has(server.name) && !ORCHESTRATOR_SERVERS.has(server.name) && (ownToggle || server.status !== "disabled"));
		const total = data.length + own.length;
		if (total === 0) return undefined;
		const rows = data.map((connector) => ({ connector, report: reported.get(connector.key), state: connectorRowState(connector, reported.get(connector.key)) }));
		return {
			hostId,
			label: t("chat.connectors.chip", { count: total }),
			attention: rows.some((row) => row.state === "needsSignIn") || (ownSignIn && own.some(canSignInOwn))
				? t(stateKeys.needsSignIn)
				: rows.some((row) => row.state === "failed") || own.some((server) => server.status === "failed" || server.status === "cancelled")
					? t(stateKeys.failed)
					: undefined,
			rows,
			own,
			fromOrchestrator: t("chat.connectors.fromOrchestrator"),
			fromAgent: t("chat.connectors.fromAgent", { agent: agentName }),
			ownSignIn,
			ownToggle,
			toggling,
			toggleOwn,
			signIn: setSigningIn,
			watch: setWatching,
		};
	}, [agentName, data, enabled, hostId, ownSignIn, ownToggle, reported, servers, t, toggleOwn, toggling]);
	const ownRefusal = (name: string) => {
		const row = reported.get(name);
		if (row?.status === "failed") return row.error || t("chat.connectors.failed");
		return row?.failureReason === "signInFailed" ? row.error : undefined;
	};
	const dialog = signingIn ? (
		<ConnectorSignInDialog
			key="connector-sign-in"
			connector={{ id: signingIn.key, name: signingIn.name, signedIn: false }}
			hostId={hostId}
			own={signingIn.own ? { sessionId, ready: reported.get(signingIn.key)?.status === "ready", refused: ownRefusal(signingIn.key) } : undefined}
			onClose={(signedIn) => {
				setSigningIn(null);
				void refetch();
				if (signedIn && !signingIn.own && reported.get(signingIn.key)?.status !== "ready") onSignedIn?.({ key: signingIn.key, name: signingIn.name });
			}}
		/>
	) : null;
	return { connectors, dialog };
}

/**
 * The composer's + menu row for connectors. Choosing it keeps the menu open and
 * turns it into the connector list (ConnectorsMenuPanel), in place, as the
 * Artifacts row does.
 */
export function ConnectorsMenuEntry({ connectors, onOpen, focused = false }: {
	connectors: ChatConnectors;
	onOpen: () => void;
	/** Takes focus when shown, as it does on the way back from the list. */
	focused?: boolean;
}) {
	const { t } = useTranslation();
	const ref = useFocusOnMount(focused);
	return (
		<OptionMenuItem
			ref={ref}
			className="gap-2"
			data-telemetry-id="composer.connectors"
			onSelect={(event) => {
				event.preventDefault();
				onOpen();
			}}
		>
			<Plug aria-hidden="true" className={cn("size-icon-sm shrink-0 text-muted-foreground", connectors.attention && "text-warning")} />
			<span className="shrink-0 text-foreground">{t("settings.connectors")}</span>
			<span className="min-w-0 flex-1 truncate text-muted-foreground">
				{connectors.attention ? <><span className="text-warning">{connectors.attention}</span>{" · "}</> : null}
				{connectors.label}
			</span>
			<ChevronRight aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground" />
		</OptionMenuItem>
	);
}

/** The + menu's connector list: Orchestrator's connectors, the agent's own servers, and Manage connectors. */
export function ConnectorsMenuPanel({ connectors, onBack, onClose }: {
	connectors: ChatConnectors;
	/** Back to the + menu's own rows. */
	onBack: () => void;
	/** Closes the whole + menu, before a sign-in dialog opens. */
	onClose: () => void;
}) {
	const { t } = useTranslation();
	const { rows, own, fromOrchestrator, fromAgent, watch } = connectors;
	const back = useFocusOnMount();
	useEffect(() => {
		watch(true);
		return () => watch(false);
	}, [watch]);
	const signIn = (target: SignInTarget) => {
		onClose();
		connectors.signIn(target);
	};
	return (
		<>
			<OptionMenuItem
				ref={back}
				className="gap-2"
				onSelect={(event) => {
					event.preventDefault();
					onBack();
				}}
			>
				<ChevronLeft aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
				<span className="text-foreground">{t("settings.connectors")}</span>
			</OptionMenuItem>
			<div className="flex max-h-80 flex-col overflow-y-auto">
				{rows.length > 0 ? (
					<>
						{own.length > 0 ? <GroupLabel text={fromOrchestrator} count={rows.length} /> : null}
						<div role="list" aria-label={own.length > 0 ? fromOrchestrator : connectors.label} className="flex flex-col">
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
											onClick={() => signIn({ key: connector.key, name: connector.name })}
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
				{own.length > 0 ? (
					<>
						{rows.length > 0 ? <DropdownMenuSeparator /> : null}
						<GroupLabel text={fromAgent} count={own.length} />
						<div role="list" aria-label={fromAgent} className="flex flex-col">
							{own.map((server) => (
								<div key={server.name} role="listitem" className="flex items-start gap-3 px-2 py-1.5">
									<span className="min-w-0 flex-1 truncate text-foreground">{server.name}</span>
									{connectors.ownSignIn && canSignInOwn(server) ? (
										<Button
											type="button"
											variant="secondary"
											size="xs"
											className="shrink-0"
											aria-label={t("chat.connectors.signIn", { name: server.name })}
											onClick={() => signIn({ key: server.name, name: server.name, own: true })}
										>
											{t("settings.connectors.signIn")}
										</Button>
									) : (
										<RowStateLabel state={connectorRowState({ enabled: server.status !== "disabled", status: server.status === "needs-auth" ? "needs_signin" : "connected" }, server)} error={server.error} />
									)}
									{connectors.ownToggle ? (
										<Switch
											className="mt-0.5 shrink-0"
											aria-label={t("chat.connectors.toggle", { name: server.name })}
											checked={server.status !== "disabled"}
											disabled={connectors.toggling.has(server.name)}
											onCheckedChange={(on) => connectors.toggleOwn(server.name, on)}
										/>
									) : null}
								</div>
							))}
						</div>
					</>
				) : null}
			</div>
			{connectors.hostId ? null : (
				<>
					<DropdownMenuSeparator />
					<OptionMenuItem className="gap-2" onSelect={() => useUiStore.getState().openGlobalSettings("connectors", { preserveProject: true })}>
						<Settings2 aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
						<span className="text-foreground">{t("chat.connectors.manage")}</span>
					</OptionMenuItem>
				</>
			)}
		</>
	);
}
