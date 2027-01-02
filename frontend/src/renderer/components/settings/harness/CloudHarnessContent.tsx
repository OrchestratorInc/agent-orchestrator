import { useMutation, useQueryClient } from "@tanstack/react-query";
import { KeyRound } from "@/components/app-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../../hooks/useCloudCp";
import { CLOUD_VERSIONED_HARNESSES, cloudHarnessVersion, useCloudHarnessVersions } from "../../../hooks/useCloudHarnessVersions";
import { versionLabel } from "../../../hooks/useHarnessUpdates";
import { isAlreadyGone, useCloudAgentAccounts } from "../../../hooks/useCloudAgentAccounts";
import { useCloudAgents, type CloudAgentList } from "../../../hooks/useCloudAgents";
import { useCloudOffering } from "../../../hooks/useCloudOffering";
import { CLOUD_ENDPOINT_PROTOCOLS, CUSTOM_MODEL_ENDPOINTS_FEATURE, CUSTOM_MODEL_SESSIONS_FEATURE, endpointReadyHarnesses, useCloudCustomModels } from "../../../hooks/useCloudCustomModels";
import { useCloudOrg } from "../../../hooks/useCloudOrg";
import { providerConnectionsQueryKey, useProviderConnections } from "../../../hooks/useProviderConnections";
import type { CloudCpProviderConnection } from "../../../lib/cloud-cp";
import { agentLabel } from "../../../lib/agent-options";
import { CLOUD_AGENT_PROVIDERS, cloudAgentOffered, connectedCredentialType, isCloudHarnessConnected } from "../../../lib/cloud-agents";
import { cloudMeQueryKey } from "../../../lib/cloud-offering";
import { isCloudAgent } from "../../../../../../packages/shared/cloud/agents";
import { Button } from "../../ui/button";
import { CloudHarnessLoginPanel, type CloudHarness } from "../CloudHarnessLoginPanel";
import { SettingsRow } from "../SettingsRow";
import { CloudAgentAccountsPanel } from "./CloudAgentAccountsPanel";
import { CloudEndpointModels, CloudEndpointSavedRow } from "./CloudHarnessEndpoint";
import { CloudHarnessModelsPanel } from "./CloudHarnessModelsPanel";
import { HarnessDetailGroup, HarnessDetailRow, HarnessStatusDot } from "./harness-ui";
import { HarnessPages, useHarnessPages } from "./HarnessPages";

type CloudDetailTab = "account" | "models";

/** Subscription logins, as isCloudSubscriptionAccount counts them: not an API key. */
const CLOUD_SUBSCRIPTION_CREDENTIALS: ReadonlySet<string> = new Set(["oauth_token", "auth_json", "access_token", "google_oauth"]);

export function CloudHarnessContent({ focusAgentId, search, onDetailChange }: { focusAgentId?: string; search: string; onDetailChange?: (open: boolean) => void }) {
	const { t } = useTranslation();
	const { org } = useCloudOrg();
	const connections = useProviderConnections();
	const cloudAgents = useCloudAgents(org?.id);
	// Kept here, outside the page keyed by organization, so a focus request that was
	// handled is not replayed when the organization changes.
	const handledFocusRef = useRef<string>(undefined);
	// Kept here too: a login reloads the connections, which unmounts the page.
	const [open, setOpen] = useState<{ orgId?: string; agentId: CloudHarness | null }>({ orgId: org?.id, agentId: null });
	if (org?.id && open.orgId !== org.id) setOpen({ orgId: org.id, agentId: null });
	if (!org?.id) return <p className="px-3 py-6 text-center text-sm text-settings-muted">{t("settings.cloudAgents.signIn")}</p>;
	if (connections.error && !connections.data) return <p className="px-3 py-6 text-sm text-error" role="alert">{String(connections.error)}</p>;
	// Pages mount only once both answers are in, so rows keep their order and the layout measures its width on mount.
	if (connections.isPending || !cloudAgents.agents) return <p className="px-3 py-6 text-center text-sm text-settings-muted" role="status">{t("settings.harness.cloud.loading")}</p>;
	return <>
		{/* Mounted once connections and agents are known, so the layout measures its width on mount. */}
		{cloudAgents.error ? <p className="shrink-0 px-3 pb-3 text-sm text-error" role="alert">{t("settings.harness.cloud.listFailed")}</p> : null}
		<CloudHarnessPages key={org.id} agents={cloudAgents.agents} notReady={cloudAgents.notReady} connections={connections.data} focusAgentId={focusAgentId} handledFocusRef={handledFocusRef} onDetailChange={onDetailChange} onSelect={(agentId) => setOpen({ orgId: org.id, agentId })} orgId={org.id} search={search} selectedAgentId={open.agentId} />
		{hasSavedGitHubToken(connections.data) ? <div className="mt-3 shrink-0 border-t border-border px-3 pt-3"><SavedGitHubTokenRow /></div> : null}
	</>;
}

function CloudHarnessPages({ agents, notReady, connections, focusAgentId, handledFocusRef, onDetailChange, onSelect, orgId, search, selectedAgentId }: {
	agents: readonly CloudHarness[];
	notReady: CloudAgentList["notReady"];
	connections: CloudCpProviderConnection[] | undefined;
	focusAgentId?: string;
	handledFocusRef: { current: string | undefined };
	onDetailChange?: (open: boolean) => void;
	onSelect: (agentId: CloudHarness | null) => void;
	orgId: string;
	search: string;
	selectedAgentId: CloudHarness | null;
}) {
	const { t } = useTranslation();
	const versions = useCloudHarnessVersions();
	// Each harness can hold several accounts: its Account tab lists them instead of one login.
	// A custom base URL, as on the local side, for the harnesses that take one, when
	// the organization's offering lists custom-model-endpoints; never probed otherwise.
	const { agentAccounts, features, chatHarnesses, source, isError: offeringFailed } = useCloudOffering();
	const takesEndpoint = (agentId: CloudHarness) => features.includes(CUSTOM_MODEL_ENDPOINTS_FEATURE) && Boolean(CLOUD_ENDPOINT_PROTOCOLS[agentId]);
	// With custom model sessions, a harness whose own endpoint can run a session
	// is ready without a login, as the New Task picker counts it: it is shown
	// ready on its endpoint rather than not connected.
	const endpointSessions = features.includes(CUSTOM_MODEL_SESSIONS_FEATURE);
	const customModels = useCloudCustomModels(orgId, endpointSessions);
	const endpointHarnesses = useMemo(() => endpointReadyHarnesses(endpointSessions ? customModels.data?.connections : undefined),
		[endpointSessions, customModels.data?.connections]);
	// Cloud's own answer wins over a saved connection that still reads valid.
	const isLoggedIn = (agentId: CloudHarness) => isCloudHarnessConnected(connections, agentId) && !notReady[agentId]?.signedOut;
	// The saved connections hold only each agent's default account; the row counts its other accounts too.
	const accounts = useCloudAgentAccounts(agentAccounts);
	const hasValidAccount = (agentId: CloudHarness) => agentAccounts && !notReady[agentId]?.signedOut &&
		(accounts.data ?? []).some((account) => account.agent === agentId && account.validationState === "valid");
	const queryClient = useQueryClient();
	const outdatedLogins = agents.filter((agentId) => notReady[agentId]?.signedOut && isCloudHarnessConnected(connections, agentId)).join();
	useEffect(() => {
		if (outdatedLogins) void queryClient.invalidateQueries({ queryKey: providerConnectionsQueryKey });
	}, [outdatedLogins, queryClient]);
	const [loginAgent, setLoginAgent] = useState<CloudHarness | null>(null);
	// The login opens on the custom base URL when its row's Edit asked for it.
	const [editEndpoint, setEditEndpoint] = useState(false);
	// Like the local list: one harness open at a time, its page has Account and Models tabs.
	const [detailTab, setDetailTab] = useState<CloudDetailTab>("account");
	// A browser login waiting in a harness's accounts list, which keeps its own login state.
	const [pendingLoginAgent, setPendingLoginAgent] = useState<CloudHarness | null>(null);
	const offered = (agentId: CloudHarness) => agents.includes(agentId) && cloudAgentOffered(agentId, chatHarnesses);
	// An agent whose login is open stays listed even if a refreshed list drops it,
	// so the page never unmounts a login (which cancels it) under the person.
	const loginOpen = (agentId: CloudHarness) => agentId === (agentAccounts ? pendingLoginAgent : loginAgent);
	// An agent Cloud stopped offering stays listed while it has a saved login, so the login can still be removed.
	const listed = [...agents, ...CLOUD_AGENT_PROVIDERS.filter((agentId) => !agents.includes(agentId))].filter((agentId) =>
		offered(agentId) || loginOpen(agentId) || connections?.some((connection) => connection.provider === agentId));
	const withdrawn = (agentId: CloudHarness) => source !== undefined && !offered(agentId) && !loginOpen(agentId);
	// Until Cloud says whether it offers the agent, and which account API it takes, its login stays as it is.
	const unresolved = (agentId: CloudHarness) => source === undefined && !offered(agentId) && !loginOpen(agentId);
	const targetAgentId = listed.find((agentId) => agentId === focusAgentId);
	const [focusMissing, setFocusMissing] = useState(false);
	// Whether Cloud offers a listed agent may still be loading: the request waits for that answer, unless a login opens first.
	const focusUnknown = !targetAgentId && source === undefined && agents.some((agentId) => agentId === focusAgentId);
	const focusPending = focusUnknown && !offeringFailed && !loginAgent && !pendingLoginAgent;
	// A harness with its login open stays listed, as on the local side, so a
	// search never closes a login (and abandons a browser sign-in) mid-way.
	const rows = listed.filter((agentId) =>
		agentId === targetAgentId || loginOpen(agentId) || agentLabel(agentId).toLowerCase().includes(search.trim().toLowerCase()),
	);

	const selected = listed.find((agentId) => agentId === selectedAgentId) ?? null;
	const openDetail = (agentId: CloudHarness, tab: CloudDetailTab = "account") => {
		if (loginAgent !== agentId) setLoginAgent(null);
		onSelect(agentId);
		setDetailTab(tab);
	};
	const closeDetail = () => {
		setLoginAgent(null);
		onSelect(null);
	};

	const pages = useHarnessPages(selected, onDetailChange);
	const { split, focusPrimaryAction, highlight } = pages;
	// The open page always belongs to a listed harness: when a search leaves it
	// out, the first match opens instead, or none when nothing matches. A narrow
	// layout goes back to the list only when Cloud stops listing the harness.
	useEffect(() => {
		if (!split && selectedAgentId !== null && !listed.includes(selectedAgentId)) closeDetail();
		if (!split || (selectedAgentId !== null && rows.includes(selectedAgentId))) return;
		if (rows.length > 0) openDetail(rows[0]);
		else if (selectedAgentId !== null) closeDetail();
	});
	useEffect(() => {
		if (handledFocusRef.current === focusAgentId || focusPending) return;
		handledFocusRef.current = focusAgentId;
		if (!focusAgentId) return;
		if (!targetAgentId) {
			// Used up here: opening it once a later list has it could cancel a login started meanwhile.
			setFocusMissing(!focusUnknown && isCloudAgent(focusAgentId));
			return;
		}
		setFocusMissing(false);
		focusPrimaryAction(targetAgentId);
		openDetail(targetAgentId);
		highlight(targetAgentId);
	}, [focusAgentId, focusPending, focusUnknown, targetAgentId]);

	const selectedConnected = selected ? isLoggedIn(selected) : false;
	const selectedNotReady = selected ? notReady[selected] : undefined;
	const selectedOnEndpoint = selected ? !selectedConnected && endpointHarnesses.has(selected) : false;
	const selectedVersion = selected ? cloudHarnessVersion(versions.data, selected) : undefined;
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
	const accountTab = (agentId: CloudHarness) => <div className="flex flex-col gap-6">
		{selectedVersioned ? <HarnessDetailGroup title={t("settings.harness.installation")}>
			<HarnessDetailRow label={t("settings.harness.installedVersion")}>
				<span className="break-all font-mono text-xs text-settings-label">{selectedVersion ? versionLabel(selectedVersion) : versions.isPending ? t("settings.harness.cloud.loading") : t("settings.harness.versionUnavailable")}</span>
			</HarnessDetailRow>
		</HarnessDetailGroup> : null}
		{/* With accounts the list logs in: it opens on adding one while there is none. */}
		{agentAccounts ? <CloudAgentAccountsPanel key={withdrawn(agentId) ? `${agentId}-withdrawn` : agentId} agent={agentId} addFirst withdrawn={withdrawn(agentId)} endpoint={takesEndpoint(agentId)}
			onLoginPendingChange={(pending) => setPendingLoginAgent((current) => pending ? agentId : current === agentId ? null : current)} />
			: unresolved(agentId) ? <UnresolvedLogin connected={selectedConnected} failed={offeringFailed} />
			: withdrawn(agentId) ? <WithdrawnLogin key={agentId} agentId={agentId} connected={selectedConnected} />
			// As on the local Account card, the login takes the status row's place while it is open.
			: <HarnessDetailGroup title={t("settings.harness.account")}>
				{loginAgent === agentId ? null : takesEndpoint(agentId) ? <CloudEndpointSavedRow agentId={agentId} orgId={orgId} disabled={false} onEdit={() => { setEditEndpoint(true); setLoginAgent(agentId); }} /> : null}
				{loginAgent === agentId ? <CloudHarnessLoginPanel key={agentId} agent={agentId} endpoint={takesEndpoint(agentId) ? { initiallyOpen: editEndpoint } : undefined} onClose={() => { setEditEndpoint(false); setLoginAgent(null); }} /> : <HarnessDetailRow
					label={selectedConnected ? <span className="inline-flex items-center gap-2"><HarnessStatusDot tone="ok" />{t("settings.harness.loggedIn")}</span>
						: selectedOnEndpoint ? <span className="inline-flex items-center gap-2"><HarnessStatusDot tone="ok" />{t("settings.harness.cloudEndpointReady")}</span>
						: t(selectedNotReady?.signedOut ? "settings.harness.loginRequired" : "settings.harness.cloudNotConnected")}
					description={selectedConnected ? loginDescription(agentId) : undefined}
				>
					{/* On its endpoint a login is optional, so it is not the primary action. */}
					<Button type="button" data-harness-primary-action="" size="default" variant={selectedConnected || selectedOnEndpoint ? "secondary" : undefined} className="min-w-20" onClick={() => { setEditEndpoint(false); setLoginAgent(agentId); }}>
						{selectedConnected ? t("settings.harness.loginAgain") : t("settings.harness.login")}
					</Button>
				</HarnessDetailRow>}
			</HarnessDetailGroup>}
	</div>;

	const modelsTab = (agentId: CloudHarness) => {
		const cloudModels = <CloudHarnessModelsPanel agentId={agentId} orgId={orgId} connected={selectedConnected} multiAccount={Boolean(agentAccounts)} onOpenAccount={() => setDetailTab("account")} />;
		// A saved custom base URL takes the place of Cloud's list, as on the local side.
		return takesEndpoint(agentId) ? <CloudEndpointModels key={agentId} agentId={agentId} orgId={orgId} fallback={cloudModels} /> : cloudModels;
	};

	return <>
		{focusMissing && focusAgentId && !targetAgentId ? <p className="shrink-0 px-3 pb-3 text-sm text-settings-muted" role="status">{t("settings.harness.cloud.focusMissing", { agent: agentLabel(focusAgentId) })}</p> : null}
		<HarnessPages
			pages={pages}
			agentIds={rows}
			emptyText={listed.length === 0 ? t("settings.harness.cloud.noneOffered") : undefined}
			row={(agentId) => {
				const loggedIn = isLoggedIn(agentId) || hasValidAccount(agentId);
				const onEndpoint = !loggedIn && endpointHarnesses.has(agentId);
				const problem = notReady[agentId];
				// An endpoint runs without a login, so being signed out is no problem there.
				const problemLabel = !problem || (problem.signedOut && onEndpoint) ? null : t(problem.signedOut ? "settings.harness.loginRequired" : "settings.harness.cloud.unavailable");
				const connected = (loggedIn || onEndpoint) && !problemLabel;
				return {
					statusId: `cloud-harness-list-status-${agentId}`,
					status: problemLabel ? `${problemLabel} ${problem?.reason ?? ""}`.trim() : t(loggedIn ? "settings.harness.loggedIn" : onEndpoint ? "settings.harness.cloudEndpointReady" : "settings.harness.cloudNotConnected"),
					// Harnesses with no Cloud login or endpoint stay in place but recede, like uninstalled local ones.
					avatarClassName: !connected && "opacity-45 grayscale",
					muted: !connected,
					mark: problemLabel ? <span className="shrink-0 text-caption text-settings-muted" aria-hidden="true">{problemLabel}</span> : null,
				};
			}}
			selectedAgentId={selected}
			onOpen={(agentId) => { handledFocusRef.current = focusAgentId; setFocusMissing(false); openDetail(agentId); }}
			onBack={closeDetail}
			notice={selected && selectedNotReady && (selectedNotReady.signedOut ? selectedNotReady.reason && !selectedOnEndpoint : true) ? <p className="settings-thin-scrollbar max-h-20 shrink-0 overflow-y-auto wrap-anywhere whitespace-pre-line text-sm text-settings-muted">
				{selectedNotReady.signedOut ? null : `${t("settings.harness.cloud.unavailableDetail", { agent: agentLabel(selected) })} `}{selectedNotReady.reason}
			</p> : null}
			tabs={selected ? [
				{ value: "account", label: t("settings.harness.tabAccount"), content: accountTab(selected) },
				{ value: "models", label: t("settings.harness.tabModels"), fill: true, content: modelsTab(selected) },
			] : []}
			tab={detailTab}
			onTabChange={(value) => { if (value !== "account") setLoginAgent(null); setDetailTab(value); }}
		/>
	</>;
}

/** A saved login while Cloud has not said whether it still offers the agent: shown, not changeable. */
function UnresolvedLogin({ connected, failed }: { connected: boolean; failed: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	return <HarnessDetailGroup title={t("settings.harness.account")}>
		<HarnessDetailRow
			label={connected ? <span className="inline-flex items-center gap-2"><HarnessStatusDot tone="ok" />{t("settings.harness.loggedIn")}</span> : t("settings.harness.cloudNotConnected")}
			description={t(failed ? "projectBots.create.cloudLoadFailed" : "settings.harness.cloud.loading")}
		>
			{failed ? <Button type="button" data-harness-primary-action="" variant="secondary" onClick={() => void queryClient.refetchQueries({ queryKey: cloudMeQueryKey })}>{t("settings.harness.retry")}</Button> : null}
		</HarnessDetailRow>
	</HarnessDetailGroup>;
}

/** The saved login of an agent Cloud stopped offering, on a control plane that keeps one login per agent. */
function WithdrawnLogin({ agentId, connected }: { agentId: CloudHarness; connected: boolean }) {
	const { t } = useTranslation();
	const { client } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const remove = useMutation({
		mutationFn: async () => {
			try {
				await client.deleteUserAgentConnection(agentId);
			} catch (error) {
				if (!isAlreadyGone(error)) throw error;
			}
		},
		onSettled: () => queryClient.invalidateQueries({ queryKey: providerConnectionsQueryKey }),
	});
	return <HarnessDetailGroup title={t("settings.harness.account")}>
		{remove.isError ? <p role="alert" className="px-3 py-2.5 text-xs text-error">{remove.error.message}</p> : null}
		<HarnessDetailRow
			label={connected ? <span className="inline-flex items-center gap-2"><HarnessStatusDot tone="ok" />{t("settings.harness.loggedIn")}</span> : t("settings.harness.cloudNotConnected")}
			description={t("settings.cloudAgents.withdrawn", { agent: agentLabel(agentId) })}
		>
			<Button data-harness-primary-action="" loading={remove.isPending} loadingLabel={t("settings.agentAccounts.removing")} onClick={() => remove.mutate()} type="button" variant="destructive-ghost">
				{t("settings.agentAccounts.remove")}
			</Button>
		</HarnessDetailRow>
	</HarnessDetailGroup>;
}

/** A GitHub token saved for Cloud before it reached GitHub through the GitHub App, whatever its last check said. */
function hasSavedGitHubToken(connections: CloudCpProviderConnection[] | undefined): boolean {
	return (connections ?? []).some((connection) => connection.provider === "github" && connection.label === "default");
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
				if (!isAlreadyGone(error)) throw error;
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
		<Button loading={remove.isPending} loadingLabel={t("settings.cloudAgents.savedGitHubToken.removing")} onClick={() => remove.mutate()} type="button" variant="destructive-ghost">
			{t("settings.cloudAgents.savedGitHubToken.remove")}
		</Button>
	</SettingsRow>;
}
