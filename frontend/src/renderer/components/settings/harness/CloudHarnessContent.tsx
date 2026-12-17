import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, CircleArrowUp, KeyRound, LoaderCircle } from "@/components/app-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../../hooks/useCloudCp";
import { CLOUD_VERSIONED_HARNESSES, describeCloudHarness, useCloudHarnessVersions } from "../../../hooks/useCloudHarnessVersions";
import { versionLabel } from "../../../hooks/useHarnessUpdates";
import { useCloudOffering } from "../../../hooks/useCloudOffering";
import { CLOUD_ENDPOINT_PROTOCOLS, CUSTOM_MODEL_ENDPOINTS_FEATURE, CUSTOM_MODEL_SESSIONS_FEATURE, endpointReadyHarnesses, useCloudCustomModels } from "../../../hooks/useCloudCustomModels";
import { useCloudOrg } from "../../../hooks/useCloudOrg";
import { providerConnectionsQueryKey, useProviderConnections } from "../../../hooks/useProviderConnections";
import { CloudCpError, type CloudCpProviderConnection } from "../../../lib/cloud-cp";
import { agentLabel, type AgentId } from "../../../lib/agent-options";
import { CLOUD_AGENT_PROVIDERS, connectedCredentialType, isCloudHarnessConnected } from "../../../lib/cloud-agents";
import { cn } from "../../../lib/utils";
import { AgentAvatar } from "../../AgentAvatar";
import { Button } from "../../ui/button";
import { Pressable } from "../../ui/pressable";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import { CloudHarnessLoginPanel, type CloudHarness } from "../CloudHarnessLoginPanel";
import { SettingsRow } from "../SettingsRow";
import { CloudAgentAccountsPanel } from "./CloudAgentAccountsPanel";
import { CloudEndpointModels, CloudEndpointSavedRow } from "./CloudHarnessEndpoint";
import { CloudHarnessInstallation, cloudNeedsAttention, type CloudHarnessAction, type HarnessCloudState } from "./CloudHarnessInstallation";
import { CloudHarnessModelsPanel } from "./CloudHarnessModelsPanel";
import { FOCUS_HIGHLIGHT_MS, HARNESS_TAB_CLASS, HARNESS_TABS_CLASS, HarnessDetailGroup, HarnessDetailRow, HarnessStatusDot, useWideLayout } from "./harness-ui";

type CloudDetailTab = "account" | "models";

/** Subscription logins, as isCloudSubscriptionAccount counts them: not an API key. */
const CLOUD_SUBSCRIPTION_CREDENTIALS: ReadonlySet<string> = new Set(["oauth_token", "auth_json", "access_token", "google_oauth"]);

export function CloudHarnessContent({ focusAgentId, search, onDetailChange }: { focusAgentId?: string; search: string; onDetailChange?: (open: boolean) => void }) {
	const { t } = useTranslation();
	const { org } = useCloudOrg();
	const connections = useProviderConnections();
	if (!org?.id) return <p className="px-3 py-6 text-center text-sm text-settings-muted">{t("settings.cloudAgents.signIn")}</p>;
	if (connections.error) return <p className="px-3 py-6 text-sm text-error" role="alert">{String(connections.error)}</p>;
	if (connections.isPending) return null;
	return <>
		{/* Mounted once connections are known, so the layout measures its width on mount. */}
		<CloudHarnessPages key={org.id} connections={connections.data} focusAgentId={focusAgentId} onDetailChange={onDetailChange} orgId={org.id} search={search} />
		{hasSavedGitHubToken(connections.data) ? <div className="mt-3 shrink-0 border-t border-border px-3 pt-3"><SavedGitHubTokenRow /></div> : null}
	</>;
}

function CloudHarnessPages({ connections, focusAgentId, onDetailChange, orgId, search }: {
	connections: CloudCpProviderConnection[] | undefined;
	focusAgentId?: string;
	onDetailChange?: (open: boolean) => void;
	orgId: string;
	search: string;
}) {
	const { t } = useTranslation();
	const versions = useCloudHarnessVersions();
	const [cloudPending, setCloudPending] = useState<ReadonlySet<AgentId>>(new Set());
	const cloudPendingRef = useRef(new Set<AgentId>());
	const [cloudErrors, setCloudErrors] = useState<Partial<Record<AgentId, { message: string; action: CloudHarnessAction }>>>({});
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => { mountedRef.current = false; };
	}, []);
	const cloudState = (agentId: AgentId): HarnessCloudState | undefined => !versions.expected || !CLOUD_VERSIONED_HARNESSES.has(agentId) ? undefined : {
		details: describeCloudHarness(versions.data, agentId),
		loading: versions.isPending,
		pending: cloudPending.has(agentId),
		error: cloudErrors[agentId]?.message,
		failedAction: cloudErrors[agentId]?.action,
	};
	const runCloudChange = async (agentId: AgentId, action: CloudHarnessAction) => {
		const change = action === "update" ? versions.startUpdate : versions.resetVersion;
		if (cloudPendingRef.current.has(agentId)) return;
		cloudPendingRef.current.add(agentId);
		setCloudPending(new Set(cloudPendingRef.current));
		setCloudErrors((current) => ({ ...current, [agentId]: undefined }));
		try {
			const result = await change(agentId);
			const message = result.error;
			if (mountedRef.current && message) setCloudErrors((current) => ({ ...current, [agentId]: { message, action } }));
		} finally {
			cloudPendingRef.current.delete(agentId);
			if (mountedRef.current) setCloudPending(new Set(cloudPendingRef.current));
		}
	};
	// Each harness can hold several accounts: its Account tab lists them instead of one login.
	// A custom base URL, as on the local side, for the harnesses that take one, when
	// the organization's offering lists custom-model-endpoints; never probed otherwise.
	const { agentAccounts, features } = useCloudOffering();
	const takesEndpoint = (agentId: CloudHarness) => features.includes(CUSTOM_MODEL_ENDPOINTS_FEATURE) && Boolean(CLOUD_ENDPOINT_PROTOCOLS[agentId]);
	// With custom model sessions, a harness whose own endpoint can run a session
	// is ready without a login, as the New Task picker counts it: it is shown
	// ready on its endpoint rather than not connected.
	const endpointSessions = features.includes(CUSTOM_MODEL_SESSIONS_FEATURE);
	const customModels = useCloudCustomModels(orgId, endpointSessions);
	const endpointHarnesses = useMemo(() => endpointReadyHarnesses(endpointSessions ? customModels.data?.connections : undefined),
		[endpointSessions, customModels.data?.connections]);
	const [loginAgent, setLoginAgent] = useState<CloudHarness | null>(null);
	// The login opens on the custom base URL when its row's Edit asked for it.
	const [editEndpoint, setEditEndpoint] = useState(false);
	const [highlightedAgentId, setHighlightedAgentId] = useState<AgentId | null>(null);
	// Like the local list: one harness open at a time, its page has Account and Models tabs.
	const [selectedAgentId, setSelectedAgentId] = useState<CloudHarness | null>(null);
	const [detailTab, setDetailTab] = useState<CloudDetailTab>("account");
	const detailRef = useRef<HTMLDivElement>(null);
	const focusHandledRef = useRef(false);
	const focusPrimaryActionRef = useRef(false);
	const targetAgentId = CLOUD_AGENT_PROVIDERS.find((agentId) => agentId === focusAgentId);
	// A browser login waiting in a harness's accounts list, which keeps its own login state.
	const [pendingLoginAgent, setPendingLoginAgent] = useState<CloudHarness | null>(null);
	// A harness with its login open stays listed, as on the local side, so a
	// search never closes a login (and abandons a browser sign-in) mid-way.
	const rows = CLOUD_AGENT_PROVIDERS.filter((agentId) =>
		agentId === targetAgentId || agentId === loginAgent || agentId === pendingLoginAgent || agentLabel(agentId).toLowerCase().includes(search.trim().toLowerCase()),
	);

	const openDetail = (agentId: CloudHarness, tab: CloudDetailTab = "account") => {
		if (loginAgent !== agentId) setLoginAgent(null);
		setSelectedAgentId(agentId);
		setDetailTab(tab);
	};
	const closeDetail = () => {
		setLoginAgent(null);
		setSelectedAgentId(null);
	};

	// Wide layouts keep the list beside the open harness; narrow ones swap between them.
	const layoutRef = useRef<HTMLDivElement>(null);
	const split = useWideLayout(layoutRef);
	// The open page always belongs to a listed harness: when a search leaves it
	// out, the first match opens instead, or none when nothing matches.
	useEffect(() => {
		if (!split || (selectedAgentId !== null && rows.includes(selectedAgentId))) return;
		if (rows.length > 0) openDetail(rows[0]);
		else if (selectedAgentId !== null) closeDetail();
	});
	useEffect(() => {
		onDetailChange?.(selectedAgentId !== null && !split);
	}, [onDetailChange, selectedAgentId, split]);
	useEffect(() => () => onDetailChange?.(false), [onDetailChange]);

	useEffect(() => {
		if (focusHandledRef.current || !targetAgentId) return;
		focusHandledRef.current = true;
		focusPrimaryActionRef.current = true;
		openDetail(targetAgentId);
		setHighlightedAgentId(targetAgentId);
		const timer = window.setTimeout(() => setHighlightedAgentId(null), FOCUS_HIGHLIGHT_MS);
		return () => window.clearTimeout(timer);
	}, [targetAgentId]);
	useEffect(() => {
		if (!focusPrimaryActionRef.current || !selectedAgentId) return;
		const detail = detailRef.current;
		if (!detail) return;
		focusPrimaryActionRef.current = false;
		// No scrollIntoView: the open page fills the dialog, as on the local side.
		const primaryAction = detail.querySelector<HTMLElement>("[data-harness-primary-action]:not(:disabled)");
		(primaryAction ?? detail.querySelector<HTMLElement>("[role=tab][data-state=active]"))?.focus({ preventScroll: true });
	}, [selectedAgentId]);

	const selected = selectedAgentId;
	const selectedConnected = selected ? isCloudHarnessConnected(connections, selected) : false;
	const selectedOnEndpoint = selected ? !selectedConnected && endpointHarnesses.has(selected) : false;
	// Only a harness whose release Cloud manages has a version to report; others
	// run whatever their image ships (AO #9201 moves this to Cloud's answer).
	const selectedVersioned = selected ? CLOUD_VERSIONED_HARNESSES.has(selected) : false;
	// How the harness is logged in, worded as the local Account card says it.
	const loginDescription = (agentId: CloudHarness) => {
		const credentialType = connectedCredentialType(connections, agentId);
		if (CLOUD_SUBSCRIPTION_CREDENTIALS.has(credentialType)) return t("settings.harness.signedInWithAccount");
		if (credentialType === "api_key" || credentialType.endsWith("_api_key")) return t("settings.harness.usingApiKey");
		return undefined;
	};
	// Laid out like the local Account tab: the version in its own Installation
	// card, then the account.
	const selectedCloud = selected && selectedVersioned ? cloudState(selected) ?? { loading: versions.isPending, pending: false } : undefined;
	const accountTab = (agentId: CloudHarness) => <div className="flex flex-col gap-6">
		{selectedCloud ? <CloudHarnessInstallation state={selectedCloud}
			onUpdate={() => void runCloudChange(agentId, "update")}
			onReset={() => void runCloudChange(agentId, "reset")} /> : null}
		{/* With accounts the list logs in: it opens on adding one while there is none. */}
		{agentAccounts ? <CloudAgentAccountsPanel key={agentId} agent={agentId} addFirst endpoint={takesEndpoint(agentId)}
			onLoginPendingChange={(pending) => setPendingLoginAgent((current) => pending ? agentId : current === agentId ? null : current)} />
			// As on the local Account card, the login takes the status row's place while it is open.
			: <HarnessDetailGroup title={t("settings.harness.account")}>
				{loginAgent === agentId ? null : takesEndpoint(agentId) ? <CloudEndpointSavedRow agentId={agentId} orgId={orgId} disabled={false} onEdit={() => { setEditEndpoint(true); setLoginAgent(agentId); }} /> : null}
				{loginAgent === agentId ? <CloudHarnessLoginPanel key={agentId} agent={agentId} endpoint={takesEndpoint(agentId) ? { initiallyOpen: editEndpoint } : undefined} onClose={() => { setEditEndpoint(false); setLoginAgent(null); }} /> : <HarnessDetailRow
					label={selectedConnected ? <span className="inline-flex items-center gap-2"><HarnessStatusDot tone="ok" />{t("settings.harness.loggedIn")}</span>
						: selectedOnEndpoint ? <span className="inline-flex items-center gap-2"><HarnessStatusDot tone="ok" />{t("settings.harness.cloudEndpointReady")}</span>
						: t("settings.harness.cloudNotConnected")}
					description={selectedConnected ? loginDescription(agentId) : undefined}
				>
					{/* On its endpoint a login is optional, so it is not the primary action. */}
					<Button type="button" data-harness-primary-action="" size="default" variant={selectedConnected || selectedOnEndpoint ? "secondary" : undefined} className="min-w-20" onClick={() => { setEditEndpoint(false); setLoginAgent(agentId); }}>
						{selectedConnected ? t("settings.harness.loginAgain") : t("settings.harness.login")}
					</Button>
				</HarnessDetailRow>}
			</HarnessDetailGroup>}
	</div>;

	return (
		<div ref={layoutRef} data-harness-detail="" className={cn("relative flex w-full min-w-0 max-w-full min-h-0 flex-1 flex-col overflow-hidden", split && "grid-rows-[minmax(0,1fr)]", split && "grid grid-cols-[minmax(14rem,16rem)_minmax(0,1fr)] items-stretch overflow-clip rounded-xl border border-border bg-(--color-bg-primary)")}>
			{split || !selected ? (
				<div className={cn("flex w-full flex-col", split
					? "relative h-full min-h-0 max-h-full harness-list-scrollbar divide-y divide-border overflow-y-auto overscroll-contain bg-(--color-bg-secondary)"
					: "relative min-h-0 flex-1 harness-list-scrollbar divide-y divide-border overflow-y-auto overscroll-contain rounded-lg border border-border")}>
					{rows.map((agentId) => {
						const loggedIn = isCloudHarnessConnected(connections, agentId);
						const onEndpoint = !loggedIn && endpointHarnesses.has(agentId);
						const connected = loggedIn || onEndpoint;
						const current = split && selected === agentId;
						const statusId = `cloud-harness-list-status-${agentId}`;
						const cloudSide = cloudState(agentId);
						const latest = cloudSide?.details?.actionable ? cloudSide.details.latestVersion : undefined;
						const updateStatusId = `cloud-harness-list-update-${agentId}`;
						const updateStatus = cloudSide?.pending ? t("settings.harness.updating")
							: latest ? t("settings.harness.versionAvailable", { version: versionLabel(latest) })
							: cloudNeedsAttention(cloudSide) ? t("settings.harness.cloud.updateFailed")
							: undefined;
						return <Pressable key={agentId}
							aria-label={t("settings.harness.openDetails", { agent: agentLabel(agentId) })}
							// The receding avatar is visual only; its words reach screen readers here.
							aria-describedby={updateStatus ? `${statusId} ${updateStatusId}` : statusId}
							aria-current={current ? "true" : undefined}
							className={cn(
								"flex w-full items-center gap-3",
								split ? "min-h-11 shrink-0 px-3" : "min-h-12 shrink-0 px-3",
								current
									? (split ? "bg-(--color-bg-tertiary) font-medium" : "bg-accent font-medium")
									: "hover:bg-(--color-interactive-hover)",
							)}
							data-agent={agentId}
							onClick={() => openDetail(agentId)}
						>
							<span id={statusId} className="sr-only">{t(loggedIn ? "settings.harness.loggedIn" : onEndpoint ? "settings.harness.cloudEndpointReady" : "settings.harness.cloudNotConnected")}</span>
							{updateStatus ? <span id={updateStatusId} className="sr-only">{updateStatus}</span> : null}
							{/* Harnesses with no Cloud login or endpoint stay in place but recede, like uninstalled local ones. */}
							<AgentAvatar className={cn("shrink-0", split ? "size-5" : "size-6", !connected && "opacity-45 grayscale")} decorative provider={agentId} />
							<span className={cn("min-w-0 flex-1 truncate text-sm", connected || current ? "text-settings-label" : "text-settings-muted")}>{agentLabel(agentId)}</span>
							{cloudSide?.pending ? <span role="status" className="flex size-4 shrink-0 items-center justify-center"><LoaderCircle className="size-icon-md animate-spin text-settings-muted" aria-hidden="true" /><span className="sr-only">{t("settings.harness.updating")}</span></span>
								: latest ? <CircleArrowUp className="size-icon-md shrink-0 text-settings-muted" aria-label={t("settings.harness.versionAvailable", { version: versionLabel(latest) })} role="img" />
								: cloudNeedsAttention(cloudSide) ? <HarnessStatusDot tone="error" /> : null}
							{split ? null : <ChevronRight className="size-icon-md shrink-0 text-settings-muted" aria-hidden="true" />}
						</Pressable>;
					})}
					{rows.length === 0 ? <p className="px-3 py-6 text-center text-sm text-settings-muted">{t("settings.harness.noResults")}</p> : null}
				</div>
			) : null}
			{selected ? (
				<div
					className={cn("flex min-h-0 w-full min-w-0 flex-1 flex-col gap-4 overflow-hidden", split && "p-5")}
					data-agent={selected}
					data-focus-highlighted={highlightedAgentId === selected ? "" : undefined}
					ref={detailRef}
				>
					{split ? null : <div className="shrink-0">
						<Button type="button" size="sm" variant="quiet" className="-ml-2 gap-1 px-2" onClick={closeDetail}>
							<ChevronLeft aria-hidden="true" />{t("settings.harness.allHarnesses")}
						</Button>
					</div>}
					<div className={cn("-mx-2 flex shrink-0 items-center gap-3 rounded-lg px-2 py-1 transition-[background-color,box-shadow] duration-moderate", highlightedAgentId === selected && "bg-accent-weak ring-2 ring-inset ring-accent")}>
						<AgentAvatar className="size-7 shrink-0" decorative provider={selected} />
						<span className="min-w-0 flex-1 text-subtitle font-semibold leading-6 text-settings-label" id={`harness-agent-${selected}`}>{agentLabel(selected)}</span>
					</div>
					<Tabs className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" value={detailTab} onValueChange={(value) => { if (value !== "account") setLoginAgent(null); setDetailTab(value as CloudDetailTab); }}>
						<TabsList className={HARNESS_TABS_CLASS} aria-label={t("settings.harness.detailTabs", { agent: agentLabel(selected) })}>
							<TabsTrigger className={HARNESS_TAB_CLASS} value="account">{t("settings.harness.tabAccount")}</TabsTrigger>
							<TabsTrigger className={HARNESS_TAB_CLASS} value="models">{t("settings.harness.tabModels")}</TabsTrigger>
						</TabsList>
						<TabsContent value="account" className="settings-thin-scrollbar min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain pt-4">{accountTab(selected)}</TabsContent>
						<TabsContent value="models" className="min-h-0 min-w-0 gap-6 overflow-hidden pt-4 data-[state=active]:flex data-[state=active]:flex-col">
							{(() => {
								const cloudModels = <CloudHarnessModelsPanel agentId={selected} orgId={orgId} connected={selectedConnected} multiAccount={Boolean(agentAccounts)} onOpenAccount={() => setDetailTab("account")} />;
								// A saved custom base URL takes the place of Cloud's list, as on the local side.
								return takesEndpoint(selected) ? <CloudEndpointModels key={selected} agentId={selected} orgId={orgId} fallback={cloudModels} /> : cloudModels;
							})()}
						</TabsContent>
					</Tabs>
				</div>
			) : null}
		</div>
	);
}

/** A GitHub token saved for Cloud before it reached GitHub through the GitHub App, whatever its last check said. */
function hasSavedGitHubToken(connections: CloudCpProviderConnection[] | undefined): boolean {
	return (connections ?? []).some((connection) => connection.provider === "github" && connection.label === "default");
}

/** The control plane has no saved GitHub token for this person (DELETE /me/github-pat answered 404 not_found). */
function isTokenAlreadyGone(error: unknown): boolean {
	return error instanceof CloudCpError && error.status === 404 && error.code === "not_found";
}

/**
 * Nothing saves a GitHub token for Cloud any more, but the control plane keeps
 * one saved earlier and can still use it, so its owner can remove it here. The
 * row leaves once the token is gone.
 */
function SavedGitHubTokenRow() {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	const remove = useMutation({
		mutationFn: async () => {
			try {
				await client.deleteGitHubPAT();
			} catch (error) {
				// Already gone (removed from another device) is what Remove asked for.
				if (!isTokenAlreadyGone(error)) throw error;
			}
		},
		// Refetch either way, so the row matches what the control plane holds.
		onSettled: () => queryClient.invalidateQueries({ queryKey: providerConnectionsQueryKey }),
	});
	return <SettingsRow
		data-saved-github-token=""
		description={remove.isError
			? <span className="text-error" role="alert">{t("settings.cloudAgents.savedGitHubToken.errorRemove")}</span>
			: t("settings.cloudAgents.savedGitHubToken.hint")}
		icon={KeyRound}
		label={t("settings.cloudAgents.savedGitHubToken.title")}
	>
		<Button disabled={remove.isPending} onClick={() => remove.mutate()} type="button" variant="destructive-ghost">
			{remove.isPending ? t("settings.cloudAgents.savedGitHubToken.removing") : t("settings.cloudAgents.savedGitHubToken.remove")}
		</Button>
	</SettingsRow>;
}
