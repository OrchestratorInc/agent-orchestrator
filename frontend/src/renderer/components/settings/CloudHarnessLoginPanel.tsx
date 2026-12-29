import { useEffect, useId, useRef, useState } from "react";
import { KeyRound, LoaderCircle, UserRound } from "@/components/app-icons";
import { Trans, useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { agentLabel } from "../../lib/agent-options";
import { type CLOUD_AGENT_PROVIDERS, isCloudHarnessConnected } from "../../lib/cloud-agents";
import { CLOUD_BROWSER_SIGN_IN } from "../../../../../packages/shared/cloud/agents";
import { cn } from "../../lib/utils";
import { settingsQueryKey, type Settings } from "../../hooks/useSettings";
import { useCloudCp, type UseCloudCpResult } from "../../hooks/useCloudCp";
import { cloudAgentAccountLimitsQueryKey, cloudAgentAccountsListKey, cloudAgentAccountsQueryKey, useCloudAgentAccounts } from "../../hooks/useCloudAgentAccounts";
import { providerConnectionsKey } from "../../hooks/useProviderConnections";
import { refreshAccountQueries } from "../../lib/account-queries";
import { aoBridge } from "../../lib/bridge";
import type { CloudCpAddAgentAccountRequest, CloudCpAgentAccount, CloudCpProviderConnection } from "../../lib/cloud-cp";
import { KEY_FIELD_CLASS, KeyWarning } from "./providerKeyUi";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { CloudEndpointMethod } from "./harness/CloudHarnessEndpoint";
import { LOGIN_METHOD_FORM_CLASS } from "./harness/CustomEndpointMethod";
import { closeLoginMethodOnEscape, LoginMethodRow } from "./harness/harness-ui";

const BROWSER_LOGIN = "browser_login";
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The cloud harnesses and the ways each can log in. Browser login is the
// default where the harness has one: the desktop app runs the agent CLI's own
// login locally and securely sends the resulting credential to the control
// plane, so no token is pasted or displayed. Antigravity (agy) has only a
// Google sign-in. Pasting a Claude setup token or a provider API key remains
// available as a fallback, entered as the local key form takes one.
// OpenCode is multi-provider, so its credential type
// doubles as the provider the worker injects the key for. Method names and
// placeholders are translated whole; only the provider brand is inserted.
export type CloudHarness = (typeof CLOUD_AGENT_PROVIDERS)[number];

type LoginMethod =
	| { value: string; kind: "browser"; provider: "Anthropic" | "ChatGPT" | "Google" }
	| { value: "oauth_token"; kind: "setupToken" }
	| { value: "access_token"; kind: "accessToken" }
	| { value: string; kind: "apiKey"; provider: string; help: { site: string; url: string } };

// Where each provider's API key is made, linked under its key field.
const ANTHROPIC_KEY_HELP = { site: "console.anthropic.com", url: "https://console.anthropic.com/settings/keys" };
const OPENAI_KEY_HELP = { site: "platform.openai.com", url: "https://platform.openai.com/api-keys" };

const CLOUD_LOGIN_METHODS: Record<CloudHarness, readonly LoginMethod[]> = {
	"claude-code": [
		{ value: BROWSER_LOGIN, kind: "browser", provider: "Anthropic" },
		{ value: "oauth_token", kind: "setupToken" },
		{ value: "api_key", kind: "apiKey", provider: "Anthropic", help: ANTHROPIC_KEY_HELP },
	],
	codex: [
		{ value: BROWSER_LOGIN, kind: "browser", provider: "ChatGPT" },
		{ value: "api_key", kind: "apiKey", provider: "OpenAI", help: OPENAI_KEY_HELP },
	],
	cursor: [
		{ value: "api_key", kind: "apiKey", provider: "Cursor", help: { site: "cursor.com/dashboard", url: "https://cursor.com/dashboard?tab=integrations" } },
	],
	agy: [{ value: BROWSER_LOGIN, kind: "browser", provider: "Google" }],
	grok: [
		{ value: "api_key", kind: "apiKey", provider: "Grok Build", help: { site: "grok.com/dashboard", url: "https://grok.com/dashboard/api-keys" } },
	],
	opencode: [
		{ value: "opencode_api_key", kind: "apiKey", provider: "OpenCode", help: { site: "opencode.ai/auth", url: "https://opencode.ai/auth" } },
		{ value: "anthropic_api_key", kind: "apiKey", provider: "Anthropic", help: ANTHROPIC_KEY_HELP },
		{ value: "openai_api_key", kind: "apiKey", provider: "OpenAI", help: OPENAI_KEY_HELP },
		{ value: "openrouter_api_key", kind: "apiKey", provider: "OpenRouter", help: { site: "openrouter.ai/keys", url: "https://openrouter.ai/keys" } },
	],
};

/** Where a login goes when the harness can hold several accounts: "new" saves
 * it as another account, an account id signs that account in again. Signing
 * in again takes only the account's kind of login (credentialType): the
 * control plane refuses another kind, since its sessions were set up for it. */
export type CloudHarnessLoginAccount = { id: "new" | string; credentialType?: string };

// The credential a browser login produces, per harness.
// The same on the phone (packages/shared/cloud/agents.ts).
const BROWSER_LOGIN_CREDENTIAL: Partial<Record<CloudHarness, string>> = Object.fromEntries(
	Object.entries(CLOUD_BROWSER_SIGN_IN).map(([agent, signIn]) => [agent, signIn.credentialType]),
);

function loginMethodsFor(agent: CloudHarness, credentialType: string | undefined): readonly LoginMethod[] {
	const methods = CLOUD_LOGIN_METHODS[agent];
	if (!credentialType) return methods;
	if (agent === "codex" && credentialType === "access_token") return [{ value: credentialType, kind: "accessToken" }];
	const matching = methods.filter((method) =>
		(method.kind === "browser" ? BROWSER_LOGIN_CREDENTIAL[agent] : method.value) === credentialType);
	return matching.length > 0 ? matching : methods;
}

// Logs one harness in for cloud sessions, in its Account card on the
// Harness settings page (the only place cloud agent logins are made). Every
// credential is personal: it runs the caller's cloud sessions in every org they
// belong to. Without `account` the login replaces the harness's one login
// (PUT /me/providers/{agent}); with it, it adds or signs in one of its accounts.
type CloudLoginProps = {
	agent: CloudHarness;
	account?: CloudHarnessLoginAccount;
	/** Ends the API keys with the harness's custom base URL, as the local panel
	 * does; initiallyOpen opens it at once (its Edit button). */
	endpoint?: { initiallyOpen?: boolean };
	onClose: () => void;
	/** Keep the harness visible through sign-in and any confirmation retries. */
	onPendingChange?: (pending: boolean) => void;
};

export function CloudHarnessLoginPanel(props: CloudLoginProps) {
	const { client, baseUrl, userId, ready } = useCloudCp(true, { bindAccount: true });
	const identity = JSON.stringify([baseUrl, userId, props.agent, props.account?.id, props.account?.credentialType]);
	return <CloudLoginForm key={identity} {...props} client={client} baseUrl={baseUrl} userId={userId} ready={ready} />;
}

function CloudLoginForm({ agent, account, endpoint, onClose, onPendingChange, client, baseUrl, userId, ready }: CloudLoginProps & Omit<UseCloudCpResult, "loading">) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const listKey = cloudAgentAccountsListKey(baseUrl, userId);
	const connectionsKey = providerConnectionsKey(baseUrl, userId);
	const titleId = useId();
	const panelRef = useRef<HTMLElement>(null);
	const methods = loginMethodsFor(agent, account?.id === "new" ? undefined : account?.credentialType);
	const { org } = useCloudOrg(Boolean(endpoint));
	// The custom base URL row is open, so no key form is.
	const [endpointOpen, setEndpointOpen] = useState(Boolean(endpoint?.initiallyOpen));
	// Like the local panel: a sign-in starts on click, a key or token opens its
	// field under its row. With no sign-in to offer, the first key opens at once.
	const [openMethod, setOpenMethod] = useState<string | null>(endpoint?.initiallyOpen || methods.some((method) => method.kind === "browser") ? null : methods[0].value);
	const [secret, setSecret] = useState("");
	const [phase, setPhase] = useState<"idle" | "saving" | "browser" | "cancelling" | "refreshing" | "refreshFailed">("idle");
	const savedAccount = useRef(account);
	const priorAccountIds = useRef(new Set<string>());
	const needsBaseline = account?.id === "new" && methods.some((method) => method.kind === "browser");
	const accounts = useCloudAgentAccounts(needsBaseline);
	const waitingForAccounts = needsBaseline && (!accounts.isSuccess || accounts.isFetching);
	const busy = phase !== "idle" && phase !== "refreshFailed";
	const browserPending = phase === "browser" || phase === "cancelling" || phase === "refreshing";
	const pinned = phase !== "idle";
	const browserAttempt = useRef<{ cancelling: boolean } | null>(null);
	const [availability, setAvailability] = useState<"checking" | "available" | "unavailable" | "failed">("checking");
	const [error, setError] = useState<string | null>(null);

	const browserLoginLabel = (provider: "Anthropic" | "ChatGPT" | "Google") =>
		provider === "Anthropic"
			? t("cloudCredential.loginWithAnthropic")
			: provider === "Google"
				? t("cloudCredential.loginWithGoogle")
				: t("cloudCredential.loginWithChatGPT");
	const methodLabel = (method: LoginMethod) =>
		method.kind === "browser"
			? browserLoginLabel(method.provider)
			: method.kind === "accessToken" ? t("settings.harness.loginUi.methods.access_token")
			: method.kind === "setupToken" ? t("cloudCredential.method.setupToken") : t("cloudCredential.method.apiKey", { provider: method.provider });
	// The local key form's placeholders: the key's own shape where it has one.
	const placeholder = (method: LoginMethod) => method.kind === "setupToken" ? t("settings.harness.loginUi.setupTokenPlaceholder")
		: method.kind === "accessToken" ? t("settings.harness.loginUi.hints.access_token")
		: method.kind === "apiKey" && method.provider === "Anthropic" ? t("settings.harness.loginUi.claudeKeyPlaceholder")
		: method.kind === "apiKey" && method.provider === "OpenAI" ? t("settings.harness.loginUi.openaiKeyPlaceholder")
		: t("cloudCredential.pasteApiKey", { provider: method.kind === "apiKey" ? method.provider : "" });
	const browserHint = agent === "claude-code" ? t("cloudCredential.anthropicLoginDescription") : agent === "agy" ? t("cloudCredential.googleLoginDescription") : t("cloudCredential.chatgptLoginDescription");
	const canSubmit = ready && !busy && openMethod !== null && secret.trim() !== "";

	useEffect(() => {
		const panel = panelRef.current;
		if (!panel) return;
		const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
		panel.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "nearest" });
		if (!panel.contains(document.activeElement)) panel.querySelector<HTMLElement>("[data-login-method], [data-login-cancel]")?.focus({ preventScroll: true });
	}, []);

	useEffect(() => {
		if (agent !== "agy" || availability !== "checking") return;
		let current = true;
		void aoBridge.cloud.providerAuthAvailable(agent).then(
			(available) => { if (current) setAvailability(available === true ? "available" : "unavailable"); },
			() => { if (current) setAvailability("failed"); },
		);
		return () => { current = false; };
	}, [agent, availability]);

	useEffect(() => {
		const panel = panelRef.current;
		if (!panel || (document.activeElement !== document.body && !panel.contains(document.activeElement))) return;
		if (phase === "browser") panel.querySelector<HTMLElement>("[data-login-cancel]")?.focus();
		if ((phase === "idle" || phase === "refreshFailed") && !(document.activeElement instanceof HTMLInputElement)) {
			panel.querySelector<HTMLElement>("[data-login-method], [data-login-retry]")?.focus({ preventScroll: true });
		}
	}, [phase, availability, waitingForAccounts]);

	const mounted = useRef(false);
	const onPendingChangeRef = useRef(onPendingChange);
	onPendingChangeRef.current = onPendingChange;
	// Filtering the harness list must not discard the only way to retry a read.
	useEffect(() => {
		if (!pinned) return;
		onPendingChangeRef.current?.(true);
		return () => onPendingChangeRef.current?.(false);
	}, [pinned]);

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			const attempt = browserAttempt.current;
			browserAttempt.current = null;
			if (attempt && !attempt.cancelling) void aoBridge.cloud.cancelProviderAuth().catch(() => undefined);
		};
	}, []);

	const cancel = async () => {
		const attempt = browserAttempt.current;
		if (!attempt) {
			if (!busy) onClose();
			return;
		}
		if (attempt.cancelling) return;
		attempt.cancelling = true;
		setPhase("cancelling");
		setError(null);
		try {
			// Cancellation acknowledges the abort before the login finishes cleanup.
			// Only the original connect call can release this attempt for a retry.
			await aoBridge.cloud.cancelProviderAuth();
		} catch (err) {
			if (browserAttempt.current !== attempt) return;
			attempt.cancelling = false;
			setPhase("browser");
			setError(err instanceof Error ? err.message : t("cloudCredential.failed"));
		}
	};

	const confirmedAccount = () => {
		const accounts = queryClient.getQueryState<CloudCpAgentAccount[]>(listKey);
		const target = savedAccount.current;
		if (!target || accounts?.status !== "success" || accounts.isInvalidated) return;
		if (target.id !== "new") {
			return accounts.data?.find((row) => row.agent === agent && row.id === target.id && row.validationState === "valid"
				&& (!target.credentialType || row.credentialType === target.credentialType));
		}
		// Legacy browser saves have no ID. A later deletion cannot disambiguate concurrent additions.
		const added = accounts.data?.filter((row) => row.agent === agent && !priorAccountIds.current.has(row.id)
			&& row.credentialType === BROWSER_LOGIN_CREDENTIAL[agent]);
		if (added && added.length > 1) savedAccount.current = undefined;
		return added?.length === 1 && added[0].validationState === "valid" ? added[0] : undefined;
	};

	const refresh = async () => {
		const connections = queryClient.resetQueries({ queryKey: connectionsKey, exact: true });
		const list = refreshAccountQueries(queryClient, { queryKey: listKey, exact: true });
		void refreshAccountQueries(queryClient, { queryKey: [...cloudAgentAccountsQueryKey, "session", baseUrl, userId] });
		void queryClient.invalidateQueries({ queryKey: cloudAgentAccountLimitsQueryKey(baseUrl, userId), exact: true }, { cancelRefetch: false });
		if (account) {
			await list;
			const row = confirmedAccount();
			if (!row) return false;
			// Only the default account is represented in the provider list.
			if (!row.isDefault) return true;
		}
		await connections;
		if (account && !confirmedAccount()) return false;
		const providers = queryClient.getQueryState<CloudCpProviderConnection[]>(connectionsKey);
		return providers?.status === "success" && !providers.isInvalidated && isCloudHarnessConnected(providers.data, agent);
	};

	const finish = async () => {
		if (!ready) return;
		if (!mounted.current) {
			// A save can outlive Settings. Refresh waiting consumers only when
			// the initiating Cloud identity is still active, even on older hooks.
			const session = await aoBridge.cloud.getSession().catch(() => null);
			const settings = queryClient.getQueryData<Settings>(settingsQueryKey);
			if (session?.user.id === userId && settings?.cloudControlPlaneUrl === baseUrl) await refresh();
			return;
		}
		setError(null);
		setPhase("refreshing");
		const confirmed = await refresh();
		if (!mounted.current) return;
		if (!confirmed) {
			setPhase("refreshFailed");
			return;
		}
		setPhase("idle");
		onClose();
	};

	const submit = async () => {
		if (!canSubmit || openMethod === null) return;
		setPhase("saving");
		setError(null);
		try {
			const input = { credentialType: openMethod, secret: secret.trim() };
			const saved = !account
				? (await client.putUserAgentConnection(agent, input)).providerConnection
				: account.id === "new"
					? (await client.addAgentAccount({ agent, ...input, credentialType: openMethod as CloudCpAddAgentAccountRequest["credentialType"] })).agentAccount
					: (await client.replaceAgentAccountCredential(account.id, input)).agentAccount;
			if (saved.validationState !== "valid") {
				setPhase("idle");
				setError(t("cloudCredential.invalid", { state: saved.validationState }));
				return;
			}
			if (account?.id === "new") savedAccount.current = { id: saved.id };
			setSecret("");
			await finish();
		} catch (err) {
			setError(err instanceof Error ? err.message : t("cloudCredential.failed"));
			setPhase("idle");
		}
	};

	const loginWithBrowser = async () => {
		if (!ready || busy || waitingForAccounts || browserAttempt.current || (agent === "agy" && availability !== "available")) return;
		if (needsBaseline) {
			if (!accounts.data) return;
			priorAccountIds.current = new Set(accounts.data.map((row) => row.id));
		}
		const attempt = { cancelling: false };
		browserAttempt.current = attempt;
		setPhase("browser");
		setSecret("");
		setOpenMethod(null);
		setEndpointOpen(false);
		setError(null);
		try {
			// One login for local and cloud: the credential becomes the caller's
			// personal cloud connection and, for Claude Code, is also persisted
			// locally so local sessions use the same login. Only the default
			// account's (the main process reads which account the control plane
			// saved it as): another account must not change what local sessions use.
			const result = await aoBridge.cloud.connectProviderAuth({
				baseUrl,
				provider: agent,
				persistLocalClaudeToken: agent === "claude-code",
				...(account ? { account: account.id } : {}),
			});
			if (account && result !== undefined) {
				const id = typeof result === "object" && result !== null && "accountId" in result ? result.accountId : undefined;
				savedAccount.current = typeof id === "string" && ACCOUNT_ID.test(id)
					&& (account.id === "new" ? !priorAccountIds.current.has(id) : id === account.id)
					? { id, credentialType: BROWSER_LOGIN_CREDENTIAL[agent] }
					: undefined;
			}
		} catch (err) {
			if (browserAttempt.current !== attempt) return;
			browserAttempt.current = null;
			if (!attempt.cancelling) setError(err instanceof Error ? err.message : t("cloudCredential.failed"));
			setPhase("idle");
			return;
		}
		// A resolved operation saved the credential, even if Cancel arrived
		// after authentication. Verify that save before offering another login.
		browserAttempt.current = null;
		await finish();
	};

	const choose = (method: LoginMethod) => {
		if (method.kind === "browser") {
			void loginWithBrowser();
			return;
		}
		setOpenMethod(openMethod === method.value ? null : method.value);
		setEndpointOpen(false);
		setSecret("");
		setError(null);
	};

	// Account sign-ins and keys are separate lists, as on the local panel.
	const methodGroups = [
		{ id: "signIn", title: t("settings.harness.loginUi.groupSignIn"), items: methods.filter((method) => method.kind === "browser" && (agent !== "agy" || availability === "available")) },
		{ id: "keys", title: t("settings.harness.loginUi.groupKeys"), items: methods.filter((method) => method.kind !== "browser") },
	].filter((group) => group.items.length > 0);
	const hintClass = "text-xs leading-4 text-settings-muted";
	const fieldLabelClass = "block text-xs leading-4 text-settings-muted";
	// While a key form is open its errors show inside it, next to the field.
	const errorInForm = openMethod !== null && !browserPending;

	const retryNotice = (retry: () => void) => <div role="alert" className="flex flex-wrap items-center gap-x-2 text-xs leading-4 text-error">
		<span>{t("settings.harness.loginUnknown")}</span>
		<Button type="button" size="sm" variant="ghost" data-login-retry="" onClick={retry}>{t("settings.harness.retry")}</Button>
	</div>;

	return <section ref={panelRef} aria-labelledby={titleId} className="@container min-w-0 scroll-my-3 space-y-3 px-3 py-3" data-settings-inline-edit="" data-testid="cloud-harness-login" onKeyDown={(event) => {
		if (event.key !== "Escape" || event.repeat || event.nativeEvent.isComposing || !event.currentTarget.contains(event.target as Node)) return;
		event.stopPropagation();
		void cancel();
	}}>
		<div className={browserPending ? "space-y-1" : "sr-only"}>
			<h4 id={titleId} className="text-sm leading-5 font-medium text-settings-label">{t("settings.harness.loginUi.title", { agent: agentLabel(agent) })}</h4>
		</div>
		{phase === "refreshFailed" ? retryNotice(() => void finish()) : browserPending ? <div className="space-y-1">
			<p role="status" aria-live="polite" className="flex items-center gap-2 text-control leading-5 text-settings-label">
				<LoaderCircle className="size-icon-sm shrink-0 animate-spin text-settings-muted" aria-hidden="true" />
				{t(phase === "refreshing" ? "settings.harness.checkingLogin" : phase === "cancelling" ? "settings.harness.working" : "cloudCredential.waitingForBrowser")}
			</p>
			{phase === "browser" && <p className={cn(hintClass, "pl-5.5")}>{browserHint}</p>}
		</div> : <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
			{waitingForAccounts && accounts.isError ? retryNotice(() => void accounts.refetch()) : null}
			{agent === "agy" && availability === "unavailable" ? <p className={hintClass}>{t("cloudCredential.googleLoginUnavailable")}</p> : null}
			{agent === "agy" && availability === "failed" ? retryNotice(() => setAvailability("checking")) : null}
			{/* Antigravity offers its sign-in only once this build says it has one. */}
			{(waitingForAccounts && !accounts.isError) || (agent === "agy" && availability === "checking") ? <p role="status" className={cn(hintClass, "flex items-center gap-2")}>
				<LoaderCircle className="size-icon-sm shrink-0 animate-spin" aria-hidden="true" />
				{t("settings.harness.cloud.loading")}
			</p> : null}
			<fieldset disabled={busy} className="space-y-3">
				<legend className="sr-only">{t("settings.harness.loginUi.method")}</legend>
				{methodGroups.map((group) => <div key={group.id} className="space-y-1.5">
					{methodGroups.length > 1 && <p className={hintClass}>{group.title}</p>}
					{/* Rows run flush to the card's edges with hairlines between them, like the local panel's. */}
					<div className={cn("-mx-3 flex flex-col divide-y divide-border border-y border-border", methodGroups.length === 1 && "-mt-3 border-t-0")}>
						{group.items.map((method) => {
							const open = openMethod === method.value;
							return <div key={method.value}>
								<LoginMethodRow disabled={method.kind === "browser" && (!ready || waitingForAccounts)} icon={method.kind === "browser" ? UserRound : KeyRound} label={methodLabel(method)} open={method.kind === "browser" ? undefined : open} hint={method.kind === "browser" ? browserHint : undefined} onClick={() => choose(method)} />
								{open && method.kind !== "browser" ? <div className={LOGIN_METHOD_FORM_CLASS} onKeyDown={(event) => { if (!event.repeat && !event.nativeEvent.isComposing) closeLoginMethodOnEscape(event, () => choose(method)); }}>
									<label htmlFor={titleId + "-secret"} className={fieldLabelClass}>{t(method.kind === "accessToken" ? "settings.harness.loginUi.accessToken" : method.kind === "setupToken" ? "settings.harness.loginUi.setupToken" : "settings.harness.loginUi.apiKey")}</label>
									<div className="flex min-w-0 items-center gap-2">
										<Input id={titleId + "-secret"} className={cn(KEY_FIELD_CLASS, "min-w-0 flex-1")} type="password" autoComplete="off" spellCheck={false} autoFocus aria-invalid={error ? true : undefined} placeholder={placeholder(method)} value={secret} onChange={(event) => { setSecret(event.target.value); setError(null); }} />
										<Button loading={busy} loadingLabel={t("settings.agentAccounts.saving")} type="submit" disabled={!canSubmit}>
											{t("settings.harness.loginUi.save")}
										</Button>
									</div>
									{/* How to get one: the local panel's setup-token hint, or the page where the key is made. */}
									{method.kind === "setupToken" ? <p className={cn(hintClass, "col-start-2")}>{t("settings.harness.loginUi.hints.setup_token")}</p> : null}
									{method.kind === "apiKey" ? <p className={cn(hintClass, "col-start-2")}>
										<Trans
											i18nKey="cloudCredential.apiKeyHelp"
											components={{ link: <Button type="button" variant="link" className="text-settings-label" onClick={() => void aoBridge.app.openExternal(method.help.url)}>{method.help.site}</Button> }}
										/>
									</p> : null}
									{/* As the local key form: a Claude API key bills the API account, not the subscription. */}
									{agent === "claude-code" && method.kind === "apiKey" ? <KeyWarning className="col-start-2">{t("settings.agentAccounts.apiKeyBilling")}</KeyWarning> : null}
									{error ? <p role="alert" className="col-start-2 text-xs leading-4 text-error">{error}</p> : null}
								</div> : null}
							</div>;
						})}
						{group.id === "keys" && endpoint && org?.id ? <CloudEndpointMethod agentId={agent} orgId={org.id} open={endpointOpen} disabled={busy}
							onToggle={() => { setOpenMethod(null); setSecret(""); setError(null); setEndpointOpen((value) => !value); }}
							// A save that ends after this panel left closes nothing, as finish does.
							onChanged={() => { if (mounted.current) onClose(); }} /> : null}
					</div>
				</div>)}
			</fieldset>
		</form>}
		{error && !errorInForm ? <p role="alert" className="text-control leading-5 text-error">{error}</p> : null}
		{/* The panel's own actions sit together at the trailing edge, as on the local panel. */}
		<div className="flex flex-wrap items-center justify-end gap-2">
			<Button type="button" variant="outline" size="sm" data-login-cancel="" disabled={busy && phase !== "browser"} onClick={() => void cancel()}>{t("settings.harness.loginUi.cancel")}</Button>
		</div>
	</section>;
}
