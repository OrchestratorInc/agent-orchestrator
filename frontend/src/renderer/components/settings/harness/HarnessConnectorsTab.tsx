import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, LoaderCircle, RefreshCw } from "@/components/app-icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	agentAccountConnectorsQueryKey,
	agentAccountLabel,
	fetchAgentAccountConnectors,
	oneRowPerLogin,
	useAgentAccounts,
	type AgentAccountConnector,
	type AgentAccountMCPServer,
} from "../../../hooks/useAgentAccounts";
import { aoBridge } from "../../../lib/bridge";
import type { HostId } from "../../../lib/hosts";
import { Button } from "../../ui/button";
import { SettingsOptionMenu } from "../SettingsOptionMenu";
import { HarnessDetailGroup, HarnessDetailRow, HarnessStateText, HarnessTimestamp, hasValidTimestamp, type HarnessTone } from "./harness-ui";

/** The agents whose accounts carry connectors: Claude Code's claude.ai connectors, Codex's ChatGPT apps. */
export type ConnectorsProvider = "claude" | "codex";

const connectorTone: Record<AgentAccountConnector["status"], HarnessTone> = {
	connected: "ok",
	needs_auth: "off",
	failed: "error",
	unknown: "off",
	available: "off",
	disabled: "off",
};

/**
 * The providers whose connectors window was opened since a tab last read
 * the list for them. It outlives the tab: the window can close while Settings
 * shows another tab, and the next Connectors tab then reads the list again.
 */
const connectorsWindowsOpened = new Set<ConnectorsProvider>();

/**
 * The connectors each account's sessions load: for Claude Code, its claude.ai
 * connectors (Gmail, Calendar, Drive, ...); for Codex, its connected ChatGPT
 * apps, OpenAI's own apps it could connect, and the MCP servers its
 * configuration adds. Connectors belong to the provider account, so the list
 * is per Orchestrator account; it is read with that account's own login, which
 * takes seconds (Codex: up to a minute), and the daemon reuses a reading for
 * ten minutes.
 */
export function HarnessConnectorsTab({ provider, hostId, onOpenAccount }: { provider: ConnectorsProvider; hostId?: HostId; onOpenAccount: () => void }) {
	const { t } = useTranslation();
	const codex = provider === "codex";
	const queryClient = useQueryClient();
	const accountsQuery = useAgentAccounts(true, hostId);
	const accounts = oneRowPerLogin((accountsQuery.data ?? []).filter((account) => account.provider === provider));
	const [pickedId, setPickedId] = useState<string>();
	const account = accounts.find((candidate) => candidate.id === pickedId)
		?? accounts.find((candidate) => candidate.default)
		?? accounts[0];
	const accountId = account?.id;
	const queryKey = agentAccountConnectorsQueryKey(accountId ?? "", hostId);
	const connectors = useQuery({
		queryKey,
		queryFn: () => fetchAgentAccountConnectors(accountId!, false, hostId),
		enabled: Boolean(accountId),
		staleTime: 60_000,
	});
	const [checking, setChecking] = useState(false);
	const [checkError, setCheckError] = useState<string>();
	const checkAgain = async () => {
		if (!accountId) return;
		setChecking(true);
		setCheckError(undefined);
		try {
			queryClient.setQueryData(queryKey, await fetchAgentAccountConnectors(accountId, true, hostId));
		} catch (error) {
			setCheckError(error instanceof Error ? error.message : String(error));
		} finally {
			setChecking(false);
		}
	};
	// The provider's connector page opens in an Orchestrator window; closing it
	// reads the list again, so a connector just added or signed in shows up.
	// Settings can leave this tab while the window is open, so the close is
	// missed; the window's opening is remembered instead, and the tab reads the
	// list again when it next shows.
	const openWindow = (page?: string) => {
		connectorsWindowsOpened.add(provider);
		void aoBridge.app.openConnectorsWindow(provider, page);
	};
	const checkAgainRef = useRef(checkAgain);
	checkAgainRef.current = checkAgain;
	useEffect(() => aoBridge.app.onConnectorsWindowClosed((closed) => {
		if (closed !== provider) return;
		connectorsWindowsOpened.delete(provider);
		void checkAgainRef.current();
	}), [provider]);
	const refreshOnShow = useRef(false);
	useEffect(() => {
		if (!connectorsWindowsOpened.delete(provider)) return;
		refreshOnShow.current = true;
	}, [provider]);
	useEffect(() => {
		if (!refreshOnShow.current || !accountId) return;
		refreshOnShow.current = false;
		void checkAgainRef.current();
	}, [accountId]);

	if (accountsQuery.isPending) return <ConnectorsLoading label={t("settings.harness.connectors.loadingAccounts")} />;
	if (accountsQuery.error && !accountsQuery.data) {
		return <HarnessDetailGroup title={t(codex ? "settings.harness.connectors.codex.title" : "settings.harness.connectors.title")}>
			<HarnessDetailRow label={t(codex ? "settings.harness.connectors.codex.accountsFailed" : "settings.harness.connectors.accountsFailed")} description={accountsQuery.error.message}>
				<Button type="button" size="sm" variant="secondary" onClick={() => void accountsQuery.refetch()}>
					{t("settings.harness.retry")}
				</Button>
			</HarnessDetailRow>
		</HarnessDetailGroup>;
	}
	if (!account) {
		return <p className="text-sm text-settings-muted">{t(codex ? "settings.harness.connectors.codex.noAccount" : "settings.harness.connectors.noAccount")}</p>;
	}

	const reading = connectors.data;
	const busy = checking || connectors.isFetching;
	const suggested = reading?.suggested ?? [];
	const servers = reading?.mcpServers ?? [];
	const picker = accounts.length > 1 ? <SettingsOptionMenu
		aria-label={t("settings.harness.connectors.account")}
		value={account.id}
		options={accounts.map((candidate) => ({ value: candidate.id, label: agentAccountLabel(candidate, accounts, t) }))}
		onChange={(id) => { setPickedId(id); setCheckError(undefined); }}
		disabled={checking}
		menuAlign="end"
	/> : null;
	// An API-key Codex account still lists its MCP servers, so it keeps Check again.
	const showFooter = Boolean(reading || connectors.error) && (!reading?.unavailable || (codex && reading.unavailable === "api_key"));
	const unavailableDescription = reading?.unavailable === "api_key" && codex
		? t("settings.harness.connectors.codex.apiKeyDescription")
		: reading?.unavailable ? t(`settings.harness.connectors.unavailable.${reading.unavailable}.description`) : undefined;

	return <div className="flex flex-col gap-6">
		<HarnessDetailGroup title={t(codex ? "settings.harness.connectors.codex.title" : "settings.harness.connectors.title")} action={picker ?? undefined}>
			{connectors.isPending ? <HarnessDetailRow label={<ConnectorsLoading label={t(codex ? "settings.harness.connectors.codex.checking" : "settings.harness.connectors.checking")} />} />
				: reading?.unavailable ? <HarnessDetailRow
					label={t(`settings.harness.connectors.unavailable.${reading.unavailable}.title`)}
					description={unavailableDescription}
				>
					{reading.unavailable === "unsupported" ? null : <Button type="button" size="sm" variant="secondary" onClick={onOpenAccount}>
						{t("settings.harness.connectors.unavailable.action")}
					</Button>}
				</HarnessDetailRow>
				: connectors.error ? <HarnessDetailRow label={t("settings.harness.connectors.loadFailed")} description={connectors.error.message} />
				// One Codex read can fail while the other succeeds; an empty group
				// then says the read failed rather than that there is nothing.
				: reading?.error && reading.connectors.length === 0 ? <HarnessDetailRow label={t("settings.harness.connectors.checkFailed")} description={reading.error} />
				: reading && reading.connectors.length === 0 ? <HarnessDetailRow
					label={t(codex ? "settings.harness.connectors.codex.empty" : "settings.harness.connectors.empty")}
					description={t(codex ? "settings.harness.connectors.codex.emptyDescription" : "settings.harness.connectors.emptyDescription")}
				/>
				: reading?.connectors.map((connector) => <HarnessDetailRow key={connector.name} label={connector.name}>
					{connector.status === "needs_auth" ? <Button type="button" size="sm" variant="ghost" className="h-6 px-1.5 text-xs" onClick={() => openWindow(connector.connectUrl)}>
						{t("settings.harness.connectors.signIn")}<ExternalLink aria-hidden="true" />
					</Button> : null}
					<HarnessStateText tone={connectorTone[connector.status]}>{t(`settings.harness.connectors.status.${connector.status}`)}</HarnessStateText>
				</HarnessDetailRow>)}
		</HarnessDetailGroup>
		{codex && suggested.length > 0 && !reading?.unavailable ? <HarnessDetailGroup title={t("settings.harness.connectors.codex.suggestedTitle")}>
			{suggested.map((app) => <HarnessDetailRow key={app.name} label={app.name}>
				<Button type="button" size="sm" variant="ghost" className="h-6 px-1.5 text-xs" onClick={() => openWindow(app.connectUrl)}>
					{t("settings.harness.connectors.codex.connect")}<ExternalLink aria-hidden="true" />
				</Button>
			</HarnessDetailRow>)}
		</HarnessDetailGroup> : null}
		{codex && reading ? <HarnessDetailGroup title={t("settings.harness.connectors.codex.mcpTitle")}>
			{servers.length === 0 && reading.error && !reading.unavailable ? <HarnessDetailRow label={t("settings.harness.connectors.checkFailed")} description={reading.error} />
				: servers.length === 0 ? <HarnessDetailRow
				label={t("settings.harness.connectors.codex.mcpEmpty")}
				description={t("settings.harness.connectors.codex.mcpEmptyDescription")}
			/> : servers.map((server) => <McpServerRow key={server.name} server={server} />)}
		</HarnessDetailGroup> : null}
		{showFooter ? <div className="flex flex-wrap items-center gap-2">
			<Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void checkAgain()}>
				{busy ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
				{t(busy ? "settings.harness.connectors.checking" : "settings.harness.health.checkAgain")}
			</Button>
			{reading?.unavailable ? null : <Button type="button" size="sm" variant="ghost" onClick={() => openWindow()}>
				{t(codex ? "settings.harness.connectors.codex.browse" : "settings.harness.connectors.manage")}<ExternalLink aria-hidden="true" />
			</Button>}
			{reading && hasValidTimestamp(reading.checkedAt) ? <span className="ml-auto text-xs text-settings-muted">
				{t("settings.harness.connectors.checkedAt")} <HarnessTimestamp value={reading.checkedAt} />
			</span> : null}
		</div> : null}
		{checkError ? <p role="alert" className="text-xs text-error">{checkError}</p> : null}
	</div>;
}

function McpServerRow({ server }: { server: AgentAccountMCPServer }) {
	const { t } = useTranslation();
	return <HarnessDetailRow label={server.name} description={t("settings.harness.connectors.codex.tools", { count: server.tools })}>
		<HarnessStateText tone={connectorTone[server.status]}>{t(`settings.harness.connectors.status.${server.status}`)}</HarnessStateText>
	</HarnessDetailRow>;
}

function ConnectorsLoading({ label }: { label: string }) {
	return <span className="inline-flex items-center gap-2 text-sm text-settings-muted">
		<LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />{label}
	</span>;
}
