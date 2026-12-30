import { claudeKeyOnly, type ClaudePlanLogin } from "../../../../../../packages/shared/cloud/agents";
import { Plus, RefreshCw, Trash2 } from "@/components/app-icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cloudAgentAccountName, hasCloudPlanLimits, isCloudSubscriptionAccount, useCloudAgentAccountActions, useCloudAgentAccountLimits, useCloudAgentAccounts } from "../../../hooks/useCloudAgentAccounts";
import type { CloudCpAgentAccount, CloudCpAgentAccountLimits } from "../../../lib/cloud-cp";
import { CloudReadingStatusLine, isCloudLimitAgent } from "../../usage/CloudUsageLimits";
import { ConfirmDialog } from "../../ConfirmDialog";
import { Button } from "../../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { formatPlanName, LimitMeters } from "../AgentAccountsSection";
import { AccountEditDialog } from "../AccountEditDialog";
import { takenAccountColors } from "../AccountColorPicker";
import { AccountBadge } from "../../AccountBadge";
import { accountLetters, type AccountColor } from "../../../lib/account-identity";
import { agentLabel } from "../../../lib/agent-options";
import { CloudHarnessLoginPanel, type CloudHarness } from "../CloudHarnessLoginPanel";
import { useCloudOrg } from "../../../hooks/useCloudOrg";
import { useNow } from "../../../hooks/useNow";
import { CloudEndpointSavedRow } from "./CloudHarnessEndpoint";
import { HarnessDetailGroup } from "./harness-ui";

/** One harness's Cloud accounts, as the local Account tab lists a CLI's: each
 * login or key, the default one new tasks run on, signing one in again, and
 * adding or removing one. A session moves between them in its Summary. */
export function CloudAgentAccountsPanel({ agent, claudePlanLogin, addFirst = false, withdrawn = false, endpoint = false, onLoginPendingChange }: {
	agent: CloudHarness;
	claudePlanLogin?: ClaudePlanLogin;
	addFirst?: boolean;
	/** Cloud stopped offering the agent: its accounts can be removed, not signed in or added. */
	withdrawn?: boolean;
	/** Offers the harness's custom base URL, as the local Accounts card does. */
	endpoint?: boolean;
	/** Whether one of its logins is waiting on the browser, so the page keeps the harness open. */
	onLoginPendingChange?: (pending: boolean) => void;
}) {
	const { t } = useTranslation();
	const accounts = useCloudAgentAccounts();
	const actions = useCloudAgentAccountActions();
	// "new" adds an account; an account id signs that account in again.
	const [openLogin, setLogin] = useState<string | null>(null);
	// Adding opens on the custom base URL when its row's Edit asked for it.
	const [editEndpoint, setEditEndpoint] = useState(false);
	const { org } = useCloudOrg(endpoint);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState("");
	const [removing, setRemoving] = useState<CloudCpAgentAccount | null>(null);
	const [editing, setEditing] = useState<CloudCpAgentAccount | null>(null);
	const rows = (accounts.data ?? []).filter((account) => account.agent === agent);
	const savedType = rows.find((row) => row.id === openLogin)?.credentialType;
	const keyOnly = claudeKeyOnly(agent, claudePlanLogin, savedType);
	const login = withdrawn ? null : keyOnly && savedType === "oauth_token" ? "new" : openLogin;
	const letters = accountLetters(rows.map((account) => ({ ...account, provider: account.agent })));
	const takenBy = (self: CloudCpAgentAccount) => takenAccountColors(
		rows.map((account) => ({ ...account, provider: account.agent, color: accountColor(account) })),
		{ id: self.id, provider: agent },
		(account) => `${letters.get(account.id) ?? ""} · ${cloudAgentAccountName(account, t)}`,
	);
	const showLimits = isCloudLimitAgent(agent);
	const limits = useCloudAgentAccountLimits(showLimits);
	const readings = new Map((limits.data ?? []).map((reading) => [reading.accountId, reading]));
	const now = useNow(30_000);
	// Opens on adding one only once the list shows there is none: a harness with
	// an account lists it, as the local Accounts card does, without a login open.
	const addFirstHandled = useRef(false);
	const empty = accounts.isSuccess && rows.length === 0;
	useEffect(() => {
		if (!addFirst || addFirstHandled.current || !accounts.isSuccess) return;
		addFirstHandled.current = true;
		if (empty) setLogin("new");
	}, [accounts.isSuccess, addFirst, empty]);

	const run = async (key: string, action: () => Promise<unknown>) => {
		setBusy(key);
		setError("");
		try {
			await action();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};
	const loginPanel = (id: string) => login === id
		? <CloudHarnessLoginPanel key={keyOnly ? "api_key" : agent} keyOnly={keyOnly} agent={agent} account={{ id, credentialType: id === "new" ? undefined : savedType }}
			// Only a new sign-in offers it: signing an account in again keeps to that account.
			endpoint={endpoint && id === "new" ? { initiallyOpen: editEndpoint } : undefined}
			onClose={() => setLogin(null)} onPendingChange={onLoginPendingChange} />
		: null;

	return <>
		<HarnessDetailGroup
			title={t("settings.codexAccounts.title")}
			// Refresh and add, as the local Accounts card has them.
			action={<div className="flex items-center gap-1">
				<Tooltip><TooltipTrigger asChild><Button loading={busy === "refresh"} type="button" size="icon-sm" variant="ghost" aria-label={t("usage.refresh")} disabled={busy !== null} onClick={() => void run("refresh", showLimits ? actions.refreshLimits : actions.refresh)}><RefreshCw aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t("usage.refresh")}</TooltipContent></Tooltip>
				{withdrawn ? null : <Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="secondary" aria-label={t("settings.codexAccounts.add")} disabled={busy !== null || login !== null} onClick={() => { setError(""); setEditEndpoint(false); setLogin("new"); }}><Plus aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t("settings.codexAccounts.add")}</TooltipContent></Tooltip>}
			</div>}
		>
			{withdrawn ? <p className="px-3 py-2.5 text-xs text-muted-foreground">{t("settings.cloudAgents.withdrawn", { agent: agentLabel(agent) })}</p> : null}
			{error ? <p role="alert" className="px-3 py-2.5 text-xs text-error">{error}</p> : null}
			{endpoint && org?.id ? <CloudEndpointSavedRow agentId={agent} orgId={org.id} disabled={busy !== null || login !== null} onEdit={() => { setError(""); setEditEndpoint(true); setLogin("new"); }} /> : null}
			{loginPanel("new")}
			{accounts.isError ? <p role="alert" className="px-3 py-2.5 text-xs text-error">{accounts.error.message}</p> : null}
			{accounts.isLoading ? <p className="px-3 py-2.5 text-xs text-muted-foreground">{t("settings.agentAccounts.loading")}</p> : null}
			{rows.map((account) => <div key={account.id}>
				<CloudAccountRow
					account={account}
					reading={showLimits ? readings.get(account.id) : undefined}
					now={now}
					busy={busy !== null || login !== null}
					letters={rows.length > 1 ? letters.get(account.id) : undefined}
					onMakeDefault={() => void run(`default:${account.id}`, () => actions.makeDefault(account.id))}
					needsKey={agent === "claude-code" && claudePlanLogin === "off" && account.credentialType === "oauth_token"}
					onSignInAgain={withdrawn ? undefined : () => { setError(""); setEditEndpoint(false); setLogin(account.id); }}
					onEdit={() => { setError(""); setEditing(account); }}
					onRemove={() => { setError(""); setRemoving(account); }}
				/>
				{loginPanel(account.id)}
			</div>)}
		</HarnessDetailGroup>
		{editing ? <AccountEditDialog
			account={{ name: editing.name, email: editing.email, color: accountColor(editing) }}
			label={cloudAgentAccountName(editing, t)}
			// A control plane from before account colors sends none, and takes only a name.
			takenColors={editing.color === undefined ? undefined : takenBy(editing)}
			onSave={(change) => actions.update(editing.id, change)}
			onClose={() => setEditing(null)}
		/> : null}
		{removing ? <ConfirmDialog open destructive
			title={t("settings.agentAccounts.remove")}
			description={t("settings.agentAccounts.cloudRemoveDescription", { email: cloudAgentAccountName(removing, t) })}
			busyLabel={t("settings.agentAccounts.removing")}
			confirmLabel={t("settings.agentAccounts.remove")}
			busy={busy === `remove:${removing.id}`}
			error={error || undefined}
			onConfirm={() => void run(`remove:${removing.id}`, async () => { await actions.remove(removing.id); setRemoving(null); })}
			onOpenChange={(open) => { if (!open) setRemoving(null); }}
		/> : null}
	</>;
}

/** A window that has reset since the reading starts again from nothing. */
const meterWindows = (reading: CloudCpAgentAccountLimits, now: Date) => reading.windows.map((window) =>
	window.resetsAt && Date.parse(window.resetsAt) <= now.getTime() ? { ...window, usedPercent: 0, resetsAt: undefined, hasReset: true } : window);

const accountColor = (account: CloudCpAgentAccount): AccountColor | undefined => account.color || undefined;

function CloudAccountRow({ account, reading, now, busy, letters, needsKey, onMakeDefault, onSignInAgain, onEdit, onRemove }: {
	account: CloudCpAgentAccount;
	reading?: CloudCpAgentAccountLimits;
	now: Date;
	busy: boolean;
	/** The badge's letters, when the harness has 2 or more accounts. */
	letters?: string;
	onMakeDefault: () => void;
	needsKey: boolean;
	onSignInAgain?: () => void;
	onEdit: () => void;
	onRemove: () => void;
}) {
	const { t } = useTranslation();
	const plan = formatPlanName(account.plan);
	const invalid = account.validationState === "invalid";
	const meta = [
		plan ? t("settings.codexAccounts.planLabel", { name: plan }) : null,
		// A name the user gave hides the login's email; keep it findable.
		account.name && account.email ? account.email : null,
		invalid ? t("settings.agentAccounts.signedOut") : hasCloudPlanLimits(account) ? null : t("settings.agentAccounts.noSubscription"),
	].filter(Boolean).join(" · ");
	return <div className="px-3 py-2.5" data-agent-account={account.id}>
		<div className="flex items-start justify-between gap-3">
			<div className="min-w-0">
				<p className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
					{letters ? <AccountBadge provider={account.agent} name={account.name} email={account.email} color={accountColor(account)} letters={letters} /> : null}
					<span className="truncate">{cloudAgentAccountName(account, t)}</span>
				</p>
				{meta ? <p className="mt-0.5 truncate text-xs text-muted-foreground">{meta}</p> : null}
			</div>
			<div className="flex shrink-0 items-center gap-2">
				{/* A signed-out login, or a subscription login that can be redone in the browser; a working key has nothing to sign in again. */}
				{onSignInAgain && (invalid || isCloudSubscriptionAccount(account)) ? <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onSignInAgain}>{needsKey ? t("cloudCredential.addKey") : t("settings.agentAccounts.signInAgain")}</Button> : null}
				{account.isDefault
					? <span className="text-xs text-muted-foreground">{t("settings.agentAccounts.default")}</span>
					: invalid ? null : <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onMakeDefault}>{t("settings.agentAccounts.makeDefault")}</Button>}
				<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onEdit}>{t("settings.agentAccounts.edit")}</Button>
				<Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="destructive-ghost" aria-label={t("settings.agentAccounts.remove")} disabled={busy} onClick={onRemove}><Trash2 aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t("settings.agentAccounts.remove")}</TooltipContent></Tooltip>
			</div>
		</div>
		{invalid && account.invalidReason ? <p className="mt-2 text-xs text-warning">{account.invalidReason}</p> : null}
		{!invalid && reading ? <>
			<CloudReadingStatusLine reading={reading} now={now} className="mt-2" />
			<LimitMeters windows={meterWindows(reading, now)} />
		</> : null}
	</div>;
}
