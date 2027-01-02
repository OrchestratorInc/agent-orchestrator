import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cloudAgentAccountName, hasCloudPlanLimits, isCloudSubscriptionAccount, useCloudAccountTokens, useCloudAgentAccountActions, useCloudAgentAccountLimits, useCloudAgentAccounts } from "../../../hooks/useCloudAgentAccounts";
import { agentLabel } from "../../../lib/agent-options";
import { accountNameWithEmail } from "../../../lib/account-identity";
import { useCloudCp } from "../../../hooks/useCloudCp";
import { cloudReadingFor, cloudRefreshMessage, cloudWindowLabel, CloudReadingStatusLine, isCloudLimitAgent, SessionUsageHint } from "../../usage/CloudUsageLimits";
import { formatPlanName, LimitMeters } from "../AgentAccountsSection";
import { accountBadges, HarnessAccounts, useAccountOperation } from "./HarnessAccounts";
import { CloudHarnessLoginPanel, type CloudHarness } from "../CloudHarnessLoginPanel";
import { useCloudOrg } from "../../../hooks/useCloudOrg";
import { useNow } from "../../../hooks/useNow";
import { CloudEndpointSavedRow } from "./CloudHarnessEndpoint";

/** One harness's Cloud accounts, as the local Account tab lists a CLI's: each
 * login or key, the default one new tasks run on, signing one in again, and
 * adding or removing one. A session moves between them in its Summary. */
export function CloudAgentAccountsPanel(props: Parameters<typeof CloudAccounts>[0]) {
	const { baseUrl, userId } = useCloudCp();
	return <CloudAccounts key={JSON.stringify([baseUrl, userId, props.agent])} {...props} />;
}

function CloudAccounts({ agent, addFirst = false, withdrawn = false, endpoint = false, onLoginPendingChange }: {
	agent: CloudHarness;
	addFirst?: boolean;
	/** Cloud stopped offering the agent. Its saved accounts can still be removed. */
	withdrawn?: boolean;
	/** Offers the harness's custom base URL, as the local Accounts card does. */
	endpoint?: boolean;
	/** Whether one of its logins is waiting on the browser, so the page keeps the harness open. */
	onLoginPendingChange?: (pending: boolean) => void;
}) {
	const { t } = useTranslation();
	const accounts = useCloudAgentAccounts();
	const actions = useCloudAgentAccountActions({ askVendor: agent === "codex" });
	// "new" adds an account; an account id signs that account in again.
	const [openLogin, setLogin] = useState<string | null>(null);
	const login = withdrawn ? null : openLogin;
	// Adding opens on the custom base URL when its row's Edit asked for it.
	const [editEndpoint, setEditEndpoint] = useState(false);
	const { org } = useCloudOrg(endpoint);
	const operation = useAccountOperation();
	const rows = (accounts.data ?? []).filter((account) => account.agent === agent);
	const identities = rows.map(({ color, ...account }) => ({ ...account, provider: agent, color: color || undefined, canColor: color !== undefined }));
	const label = (account: (typeof rows)[number]) => accountNameWithEmail(account) || cloudAgentAccountName(account, t);
	const badges = accountBadges(identities, agent, label);
	const usage = useCloudAccountTokens(rows.length > 0 && agent !== "cursor");
	const tokens = new Map(usage.data?.filter((item) => item.agent === agent && item.total.requests > 0 && !item.total.requestsWithoutUsage)
		.map((item) => [item.accountId, item.total.totalTokens]));
	const showLimits = isCloudLimitAgent(agent);
	const limits = useCloudAgentAccountLimits(showLimits);
	const readings = new Map((limits.data ?? []).map((reading) => [reading.accountId, reading]));
	const now = useNow(30_000);
	// Opens on adding one only once the list shows there is none: a harness with
	// an account lists it, as the local Accounts card does, without a login open.
	const addFirstHandled = useRef(false);
	const empty = accounts.isSuccess && rows.length === 0;
	useEffect(() => {
		if (withdrawn || !addFirst || addFirstHandled.current || !accounts.isSuccess) return;
		addFirstHandled.current = true;
		if (empty) setLogin("new");
	}, [accounts.isSuccess, addFirst, empty, withdrawn]);

	const loginPanel = (id: string) => login === id
		? <CloudHarnessLoginPanel key={`panel:login:${id}`} agent={agent} account={{ id, credentialType: rows.find((row) => row.id === id)?.credentialType }}
			// Only a new sign-in offers it: signing an account in again keeps to that account.
			endpoint={endpoint && id === "new" ? { initiallyOpen: editEndpoint } : undefined}
			onClose={() => setLogin(null)} onPendingChange={onLoginPendingChange} />
		: null;

	const subscriptions = showLimits && rows.some(hasCloudPlanLimits);
	return <HarnessAccounts cloud harness={agent} badges={badges} actions={actions} operation={operation}
		loading={accounts.isLoading} readError={accounts.error}
		loginOpen={login !== null} adding={login === "new"}
		onAdd={withdrawn ? undefined : () => { setEditEndpoint(false); setLogin("new"); }}
		panels={login && login !== "new" ? [{ id: login, node: loginPanel(login) }] : []}
		refresh={async () => {
			if (!subscriptions) return actions.refresh();
			return cloudRefreshMessage(rows, limits.data, await actions.refreshLimits(), t);
		}}
		rows={identities.map((account) => {
			const invalid = account.validationState === "invalid";
			const plan = formatPlanName(account.plan);
			const reading = cloudReadingFor(account, readings.get(account.id));
			const showUsage = showLimits && !invalid && hasCloudPlanLimits(account);
			return {
				account, label: label(account), isDefault: account.isDefault,
				canColor: account.canColor, usable: account.validationState === "valid",
				signIn: !withdrawn && (invalid || isCloudSubscriptionAccount(account)) ? { start: () => setLogin(account.id) } : undefined,
				tokens: tokens.get(account.id),
				meta: [
					plan ? t("settings.codexAccounts.planLabel", { name: plan }) : null,
					invalid ? t("settings.agentAccounts.signedOut") : account.validationState === "pending" ? t("settings.harness.checkingLogin")
						: !hasCloudPlanLimits(account) ? t("settings.agentAccounts.noSubscription") : null,
				],
				details: <>
					{invalid && account.invalidReason ? <p className="mt-2 text-xs text-warning">{account.invalidReason}</p> : null}
					{agent === "claude-code" && account.credentialType === "oauth_token" && !account.email ?
						<p className="mt-1 text-xs text-muted-foreground">{t("settings.agentAccounts.missingEmail")}</p> : null}
					{showUsage && reading ? <>
						<CloudReadingStatusLine reading={reading} now={now} className="mt-2" />
						<LimitMeters now={now} windows={reading.windows.map((window) => ({ ...window, label: cloudWindowLabel(window, agent, t) }))} />
					</> : showUsage && limits.data && !limits.isError ? <p className="mt-2 text-xs text-muted-foreground">{t("usage.cloudLimits.noReading")}</p> : null}
				</>,
			};
		})}
		footer={subscriptions && agent !== "codex" && limits.data !== null ? <div className="px-3 py-2"><SessionUsageHint /></div> : null}
	>
		{withdrawn ? <p className="px-3 py-2.5 text-xs text-muted-foreground">{t("settings.cloudAgents.withdrawn", { agent: agentLabel(agent) })}</p> : null}
		{operation.error || (subscriptions && limits.isError) ? <p role="alert" className="px-3 py-2.5 text-xs text-error">{operation.error || t("usage.limits.refreshFailed")}</p> : null}
		{subscriptions && limits.data === null ? <p className="px-3 py-2 text-xs text-muted-foreground">{t("usage.cloudLimits.unavailable.body")}</p> : null}
		{endpoint && org?.id ? <CloudEndpointSavedRow agentId={agent} orgId={org.id} disabled={operation.busy || login !== null} onEdit={() => { operation.clear(); setEditEndpoint(true); setLogin("new"); }} /> : null}
		{loginPanel("new")}
	</HarnessAccounts>;
}
