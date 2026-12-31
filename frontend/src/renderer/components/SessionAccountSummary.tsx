import { hashKey, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { LoaderCircle } from "@/components/app-icons";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AccountBadge } from "./AccountBadge";
import { accountLetters } from "../lib/account-identity";
import { agentAccountChoiceOption, agentAccountLabelById, agentAccountProviderFor, agentAccountUsable, oneRowPerLogin, useAgentAccountActions, useAgentAccounts, useSessionAgentAccounts } from "../hooks/useAgentAccounts";
import { cloudAgentAccountName, CLOUD_ACCOUNT_SWITCH_HARNESSES, useCloudAgentAccountActions, useCloudAgentAccountLimits, useCloudAgentAccounts, useCloudSessionAgentAccount } from "../hooks/useCloudAgentAccounts";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useSettings } from "../hooks/useSettings";
import { type SessionInterfaceContext, type SessionInterfaceTransition, type SessionInterfaceTransitionStatus, acceptSessionTransition, interfaceTransitionIsActive, useSessionInterfaceTransitionStatus } from "../hooks/useSessionInterfaceTransition";
import { CLOUD_AGENT_PROVIDERS } from "../lib/cloud-agents";
import { refreshAccountQueries } from "../lib/account-queries";
import type { CloudCpInterfaceTransition } from "../lib/cloud-cp";
import { LOCAL_HOST } from "../lib/hosts";
import { midTurn } from "../lib/move-runner";
import type { WorkspaceSession } from "../types/workspace";
import type { AccountChoice } from "./chat/AgentSwitchPicker";
import { ConfirmDialog } from "./ConfirmDialog";
import { AccountLimits, LimitMeters } from "./settings/AgentAccountsSection";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { cloudWindowLabel } from "./usage/CloudUsageLimits";

/** The account a session's agent runs under, and the move to another account.
 * A move is the session's durable controller handoff: the agent restarts in the
 * same conversation on the new account, or stays on the old one if that fails.
 * Moving a working agent stops its turn after asking, through `dialog`. */
export function useSessionAccountSwitch(session: WorkspaceSession, sessionHostId = session.hostId) {
	const { t } = useTranslation();
	const hostId = sessionHostId === LOCAL_HOST ? undefined : sessionHostId;
	const provider = agentAccountProviderFor(session.provider);
	// Only a live Claude Code or Codex session on a daemon has an account to show.
	const shown = Boolean(provider) && !session.cloud && !session.isTerminated;
	const shownId = shown ? session.id : undefined;
	const accounts = useAgentAccounts(shown, hostId);
	const current = useSessionAgentAccounts(shownId, hostId);
	const actions = useAgentAccountActions(hostId);
	const label = (id?: string) => agentAccountLabelById(accounts.data, id, t);
	const { currentId, onPick, moving, status, dialog, error, clearError } = useAccountMove({
		session, shown, context: hostId, label, bindingKey: actions.sessionKey(session.id),
		savedId: provider ? current.data?.[provider] : undefined,
		start: (id, stopTurn) => actions.switchSession(session.id, id, stopTurn),
	});
	const providerAccounts = useMemo(() => provider ? (accounts.data ?? []).filter((account) => account.provider === provider) : [], [accounts.data, provider]);
	const options = useMemo(() => oneRowPerLogin(providerAccounts, currentId), [currentId, providerAccounts]);
	const letters = useMemo(() => accountLetters(providerAccounts), [providerAccounts]);
	const account = options.find((option) => option.id === currentId);
	const choice = useMemo<AccountChoice | undefined>(() => {
		if (!shown || !provider) return undefined;
		return {
			options: options.map((option) => agentAccountChoiceOption(option, options, t, letters)),
			value: currentId,
			onPick,
			disabled: moving || options.length < (currentId && !account ? 1 : 2),
		};
	}, [account, currentId, letters, moving, onPick, options, provider, shown, t]);

	const loading = shown && (accounts.isLoading || current.isLoading);
	const device = providerAccounts.length === 1 ? providerAccounts[0] : undefined;
	const allowDeviceCatalog = !provider || Boolean(shown && !moving && accounts.isSuccess && accounts.fetchStatus === "idle" && current.isSuccess && current.fetchStatus === "idle" &&
		device?.device && device.default && device.id === current.data[provider] && agentAccountUsable(device));
	return { shown, loading, choice, account, allowDeviceCatalog, moving, status, dialog, error, clearError };
}

type MoveRequest = { scope: object } & (
	| { phase: "confirming"; accountId: string }
	| { phase: "submitting" }
	| { phase: "failed"; message: string }
);

const bindingReads = new WeakMap<object, { id: string; promise: Promise<void> }>();

function useAccountMove({ session, shown, bindingKey, savedId, context, label, start }: {
	session: WorkspaceSession;
	shown: boolean;
	bindingKey: QueryKey;
	savedId?: string;
	context?: SessionInterfaceContext;
	label: (id?: string) => string;
	start: (accountId: string, stopTurn: boolean, signal: AbortSignal) => Promise<SessionInterfaceTransition | CloudCpInterfaceTransition | undefined>;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { transition, status: moveStatus, queryKey } = useSessionInterfaceTransitionStatus(shown ? session.id : undefined, context);
	const endedAccountMove = moveStatus?.endedAccountMove;
	const binding = hashKey(bindingKey);
	const scope = useMemo(() => ({ binding, provider: session.provider, shown }), [binding, session.provider, shown]);
	const [request, setRequest] = useState<MoveRequest>();
	const active = request?.scope === scope ? request : undefined;
	const pending = useRef<AbortController | null>(null);
	useLayoutEffect(() => () => {
		pending.current?.abort();
		pending.current = null;
	}, [scope]);

	const accountMove = shown ? (transition?.targetAccountId ? transition : endedAccountMove) : undefined;
	const moving = interfaceTransitionIsActive(transition) && Boolean(accountMove);
	const settledPhase = endedAccountMove ? "unreported" : accountMove && !moving ? accountMove.phase : undefined;
	const settled = useMemo(() => settledPhase && accountMove?.id ? { scope, id: accountMove.id, phase: settledPhase } : undefined, [scope, accountMove?.id, settledPhase]);
	const [read, setRead] = useState<{ settled: NonNullable<typeof settled>; unavailable?: boolean; confirmed?: SessionInterfaceTransition }>();
	const reread = useEffectEvent((id: string) => {
		const filters = { queryKey: bindingKey, exact: true };
		const query = queryClient.getQueryCache().find(filters);
		if (!query) return refreshAccountQueries(queryClient, filters);
		const pending = bindingReads.get(query);
		if (pending?.id === id) return pending.promise;
		const promise = refreshAccountQueries(queryClient, filters).then(async () => {
			let joined: Promise<unknown> | undefined;
			while (query.state.fetchStatus === "fetching" && query.promise && query.promise !== joined) {
				joined = query.promise;
				await joined.catch(() => undefined);
			}
		}).finally(() => {
			if (bindingReads.get(query)?.promise === promise) bindingReads.delete(query);
		});
		bindingReads.set(query, { id, promise });
		return promise;
	});
	const finishRead = useEffectEvent((attempt: NonNullable<typeof settled>) => {
		if (attempt !== settled) return;
		if (!endedAccountMove) {
			setRead({ settled });
			return;
		}
		const binding = queryClient.getQueryState<{ agent: string; accountId: string }>(bindingKey);
		if (binding?.status !== "success" || binding.fetchStatus !== "idle" || binding.data?.agent !== session.provider || !binding.data?.accountId) {
			setRead({ settled, unavailable: true });
			return;
		}
		const status = queryClient.getQueryData<SessionInterfaceTransitionStatus>(queryKey);
		if (status?.endedAccountMove?.id === endedAccountMove.id) {
			queryClient.setQueryData(queryKey, { ...status, endedAccountMove: undefined });
		}
		setRead({ settled, confirmed: binding.data.accountId === endedAccountMove.targetAccountId ? endedAccountMove : undefined });
	});
	const unavailable = Boolean(settled && read?.settled === settled && read.unavailable);
	const recovered = unavailable && Boolean(savedId);
	useEffect(() => {
		if (!settled) return;
		if (recovered) {
			finishRead(settled);
			return;
		}
		let current = true;
		const refresh = () => {
			void reread(settled.id).then(() => { if (current) finishRead(settled); });
		};
		const timer = unavailable ? setTimeout(refresh, 1000) : undefined;
		if (!unavailable) refresh();
		return () => {
			current = false;
			clearTimeout(timer);
		};
	}, [settled, unavailable, recovered]);

	const reconciling = Boolean(settled && read?.settled !== settled) || unavailable;
	const completedMoveUnread = settledPhase === "completed" && reconciling;
	const currentId = unavailable ? undefined : moving || completedMoveUnread ? accountMove?.targetAccountId : savedId;
	const working = midTurn(session);
	const move = async (accountId: string, confirmation?: MoveRequest) => {
		if (!shown || moving || reconciling || pending.current || accountId === currentId) return;
		if (confirmation && confirmation !== active) return;
		if (working && !confirmation) {
			setRequest({ scope, phase: "confirming", accountId });
			return;
		}
		const controller = new AbortController();
		pending.current = controller;
		setRequest({ scope, phase: "submitting" });
		try {
			const accepted = await start(accountId, Boolean(confirmation), controller.signal);
			const action = accepted
				? acceptSessionTransition(queryClient, queryKey, accepted, transition?.id ?? endedAccountMove?.id, controller.signal)
				: controller.signal.aborted ? "preserve" : "refresh";
			if (action !== "preserve" && controller.signal.aborted) {
				void refreshAccountQueries(queryClient, { queryKey: bindingKey, exact: true });
				void refreshAccountQueries(queryClient, { queryKey, exact: true });
			} else if (action !== "preserve") {
				await queryClient.invalidateQueries({ queryKey, exact: true });
				if (action === "reconcile") {
					const status = queryClient.getQueryData<SessionInterfaceTransitionStatus>(queryKey);
					if (status && !status.transition && !status.endedAccountMove) {
						await refreshAccountQueries(queryClient, { queryKey: bindingKey, exact: true });
					}
				}
			}
			if (!controller.signal.aborted) setRequest(undefined);
		} catch (err) {
			if (!controller.signal.aborted) setRequest({ scope, phase: "failed", message: err instanceof Error ? err.message : String(err) });
		} finally {
			if (pending.current === controller) pending.current = null;
		}
	};
	const committed = useRef<{ scope: object; move: typeof move } | null>(null);
	useLayoutEffect(() => {
		committed.current = { scope, move };
		return () => { committed.current = null; };
	});
	const queued = useRef<string | null>(null);
	const onPick = useCallback((id: string) => {
		if (committed.current?.scope !== scope) return;
		queued.current = id;
		queueMicrotask(() => {
			if (committed.current?.scope !== scope || queued.current !== id) return;
			queued.current = null;
			void committed.current.move(id);
		});
	}, [scope]);
	const clearError = useCallback(() => setRequest((current) =>
		current?.scope === scope && current.phase === "failed" ? undefined : current), [scope]);

	// "Moved from … to …" answers the move; the next message makes it history.
	const confirmed = settledPhase === "completed" ? accountMove
		: !transition && !endedAccountMove && read?.settled?.scope === scope ? read.confirmed : undefined;
	const messagedSinceMove = Boolean(confirmed && session.lastUserMessageAt &&
		Date.parse(session.lastUserMessageAt) > Date.parse(confirmed.updatedAt));
	const movedFrom = confirmed && confirmed.targetAccountId === currentId && !messagedSinceMove
		? label(confirmed.sourceAccountId)
		: "";
	const movedTo = movedFrom ? label(currentId) : "";
	const status = unavailable ? t("quickDetails.accountUnavailable") : moving
		? t("settings.agentAccounts.switching", { email: label(accountMove?.targetAccountId) })
		: movedFrom && movedFrom !== movedTo
			? t("settings.agentAccounts.moved", { from: movedFrom, to: movedTo })
			: settledPhase === "failed" || settledPhase === "recovery_required"
				? accountMove?.errorDetail || t("settings.agentAccounts.switchFailed")
				: "";

	const dialog = active?.phase === "confirming" && !moving ? <ConfirmDialog open
		title={t("settings.agentAccounts.stopAndMoveTitle")}
		description={session.activity?.state === "blocked"
			? t("settings.agentAccounts.stopAndMoveDeciding", { email: label(active.accountId) })
			: t("settings.agentAccounts.stopAndMoveWorking", { email: label(active.accountId) })}
		confirmLabel={t("settings.agentAccounts.stopAndMove")}
		onConfirm={() => { if (committed.current?.scope === scope) void committed.current.move(active.accountId, active); }}
		onOpenChange={(open) => { if (!open) setRequest((current) => current === active ? undefined : current); }}
	/> : null;

	return { currentId, onPick, moving: moving || reconciling || active?.phase === "submitting", status, dialog,
		error: active?.phase === "failed" ? active.message : "", clearError };
}

/** The account the session's agent runs under, its limits, and the move to
 * another account. A Cloud session reads its creator's Cloud accounts; a local
 * or remote-host one the daemon's. */
export function SessionAccountSummary({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	return session.cloud ? <CloudSessionAccountSummary session={session} /> : <LocalSessionAccountSummary session={session} hostId={hostId} />;
}

function LocalSessionAccountSummary({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	const { t } = useTranslation();
	const { shown, choice, account, moving, status, dialog, error } = useSessionAccountSwitch(session, hostId ?? session.hostId);
	if (!shown || !choice) return null;

	return <section className="mt-3 border-t border-(--color-border-settings-input) pt-3" data-testid="session-account-summary">
		<div className="flex items-center justify-between gap-3">
			<p className="text-xs text-muted-foreground" data-session-account-label="">{t("settings.agentAccounts.sessionAccount")}</p>
			<div className="flex min-w-0 items-center gap-2">
				{moving ? <LoaderCircle className="size-icon-sm animate-spin text-muted-foreground" aria-hidden="true" /> : null}
				{choice.options.length < 2
					? <p className="max-w-56 truncate text-sm text-secondary-foreground">{choice.options.find((option) => option.id === choice.value)?.label}</p>
					: <Select value={choice.value ?? ""} disabled={choice.disabled} onValueChange={choice.onPick}>
						<SelectTrigger size="sm" className="max-w-56" aria-label={t("settings.agentAccounts.sessionAccount")}><SelectValue /></SelectTrigger>
						<SelectContent align="end">
							{choice.options.map((option) => <SelectItem key={option.id} value={option.id} textValue={option.label} disabled={option.disabled}>
								<span className="flex min-w-0 items-center gap-2">
									<AccountBadge provider={session.provider} accountProvider={agentAccountProviderFor(session.provider) ?? undefined} name={option.name} email={option.email} color={option.color} letters={option.letters} />
									<span className="truncate">{option.label}</span>
								</span>
							</SelectItem>)}
						</SelectContent>
					</Select>}
			</div>
		</div>
		{error ? <p className="mt-2 text-xs text-muted-foreground" role="status">{error}</p> : null}
		{status ? <p className="mt-2 text-xs text-muted-foreground" role="status">{status}</p> : null}
		{account ? <AccountLimits account={account} /> : null}
		{dialog}
	</section>;
}

/** useSessionAccountSwitch for a Cloud session: its creator's Cloud accounts for
 * its agent, and the move to another through the control plane. It answers in
 * the same shape, so the composer's account chip and the inspector's row show
 * and move a Cloud session's account as they do a local one's. Only the
 * session's creator sees it: the accounts are theirs, and only they may move it. */
export function useCloudSessionAccountSwitch(session: WorkspaceSession, { readLogin = false, readCatalog = false, liveUserId }: { readLogin?: boolean; readCatalog?: boolean; liveUserId?: string } = {}) {
	const { t } = useTranslation();
	const { agentAccounts, isError: offeringError, isLoading: offeringLoading } = useCloudOffering();
	const { loading: cloudStarting } = useCloudCp(Boolean(session.cloud));
	// Only watches the read useCloudCp makes, which stays "loading" after that read fails.
	const { settings, error: settingsError } = useSettings(undefined, false);
	const startupFailed = !settings && Boolean(settingsError);
	const meUserId = useCloudMeUserId(Boolean(session.cloud));
	const orgId = session.cloud?.orgId;
	const creator = session.cloud?.createdByUserId;
	const loginUserId = meUserId || liveUserId;
	const privateAgent = Boolean(orgId && !session.cloud?.shared && (CLOUD_AGENT_PROVIDERS as readonly string[]).includes(session.provider));
	const ownerPending = privateAgent && !session.isTerminated && !meUserId && !offeringError;
	const ownerLoading = ownerPending && ((cloudStarting && !startupFailed) || offeringLoading) && CLOUD_ACCOUNT_SWITCH_HARNESSES.includes(session.provider);
	const ownLogin = Boolean(privateAgent && loginUserId &&
		(creator === loginUserId || (meUserId && !agentAccounts && !creator)));
	const ownsAccounts = ownLogin && agentAccounts && !session.isTerminated;
	const shown = Boolean(meUserId) && ownsAccounts && CLOUD_ACCOUNT_SWITCH_HARNESSES.includes(session.provider);
	const readBinding = ownsAccounts && (shown || readLogin);
	const accounts = useCloudAgentAccounts(readBinding);
	const catalogProvider = readCatalog && !session.isTerminated && CLOUD_ACCOUNT_SWITCH_HARNESSES.includes(session.provider);
	const sharedCatalog = catalogProvider && session.cloud?.shared === true;
	const catalogBinding = catalogProvider && (sharedCatalog || agentAccounts);
	const readSession = readBinding || catalogBinding;
	const current = useCloudSessionAgentAccount(
		readSession ? orgId : undefined, readSession ? session.id : undefined, session.provider, sharedCatalog && session.runtimeConnected === true,
	);
	const actions = useCloudAgentAccountActions();
	const providerAccounts = useMemo(
		() => (accounts.data ?? []).filter((account) => account.agent === session.provider),
		[accounts.data, session.provider],
	);
	const agentMismatch = Boolean(catalogBinding && current.data?.agent && current.data.agent !== session.provider);
	const catalog = catalogBinding && current.data?.agent === session.provider ? current.data : undefined;
	const boundAccountId = catalog?.accountId;
	const effectiveAccount = !shown ? undefined : boundAccountId
		? providerAccounts.find((account) => account.id === boundAccountId)
		: providerAccounts.find((account) => account.isDefault);
	const letters = useMemo(
		() => accountLetters(providerAccounts.map((account) => ({ id: account.id, name: account.name || undefined, email: account.email || undefined, provider: account.agent }))),
		[providerAccounts],
	);
	const label = (id: string | undefined) => {
		const account = accounts.data?.find((candidate) => candidate.id === id);
		return account ? cloudAgentAccountName(account, t) : t("settings.agentAccounts.removedAccount");
	};
	// An account that stopped working cannot take the session; the control plane refuses it.
	// Kept by reference while its inputs hold, as the local choice is: the chat's
	// agent picker memoizes on it, and a new one each render re-renders the composer.
	const options = useMemo(() => providerAccounts.map((account) => ({
		id: account.id,
		label: cloudAgentAccountName(account, t),
		disabled: account.validationState !== "valid",
		name: account.name || undefined,
		email: account.email || undefined,
		letters: letters.get(account.id),
	})), [letters, providerAccounts, t]);
	const savedId = readBinding && current.isSuccess && current.data.agent === session.provider ? current.data.accountId : undefined;
	const bindingPending = ownerPending || (readBinding && (current.isPending || current.fetchStatus !== "idle"));
	const bindingId = bindingPending ? undefined : savedId;
	const { currentId, onPick, moving, status, dialog, error, clearError } = useAccountMove({
		session, shown, context: orgId ? { orgId } : undefined, label, bindingKey: actions.sessionKey(session.id, orgId ?? "", session.provider),
		savedId,
		start: (id, stopTurn, signal) => actions.switchSession(orgId!, session.id, id, stopTurn, session.mode !== "chat", signal),
	});
	const choice = useMemo<AccountChoice | undefined>(() => shown ? {
		options,
		value: currentId,
		onPick,
		disabled: moving || options.length < (currentId && !options.some((option) => option.id === currentId) ? 1 : 2),
	} : undefined, [currentId, moving, onPick, options, shown]);

	const loading = shown && (accounts.isLoading || current.isLoading);
	const bound = savedId && current.fetchStatus === "idle" && accounts.isSuccess && accounts.fetchStatus === "idle"
		? providerAccounts.find((account) => account.id === savedId) : undefined;
	return {
		shown, loading, ownerLoading, bindingPending, bindingId, bound, agentAccounts, ownLogin, meUserId, choice, label, moving, status, dialog, error, clearError,
		catalogAccountId: effectiveAccount?.id ?? boundAccountId ?? "default",
		boundAccountId,
		legacyCatalogAccount: catalog?.modelCatalogRevision ? undefined : effectiveAccount,
		bindingRevision: catalog?.boundAt ?? "",
		modelCatalogRevision: catalog?.modelCatalogRevision,
		agentMismatch,
		accountBindingReady: catalogBinding ? current.isFetched && !agentMismatch : !(catalogProvider && offeringLoading),
		legacySharedCatalog: sharedCatalog && current.isSuccess && !catalog?.modelCatalogRevision,
	};
}

function CloudSessionAccountSummary({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const { shown, choice, moving, status, dialog, error } = useCloudSessionAccountSwitch(session);
	const limits = useCloudAgentAccountLimits(shown);
	const reading = limits.data?.find((r) => r.accountId === choice?.value);
	// A window that has reset since the reading starts again from nothing, as in Usage → Cloud.
	const windows = (reading?.windows ?? []).map((w) => ({
		...w,
		label: cloudWindowLabel(w, session.provider, t),
		usedPercent: w.resetsAt && Date.parse(w.resetsAt) <= Date.now() ? 0 : w.usedPercent,
	}));
	if (!shown || !choice) return null;
	const current = choice.options.find((option) => option.id === choice.value);
	const line = status || error;
	return <section className="mt-3 border-t border-(--color-border-settings-input) pt-3" data-testid="session-account-summary">
		<div className="flex items-center justify-between gap-3">
			<p className="text-xs text-muted-foreground" data-session-account-label="">{t("settings.agentAccounts.sessionAccount")}</p>
			<div className="flex min-w-0 items-center gap-2">
				{moving ? <LoaderCircle className="size-icon-sm animate-spin text-muted-foreground" aria-hidden="true" /> : null}
				{choice.options.length < 2
					? <p className="max-w-56 truncate text-sm text-secondary-foreground">{current?.label}</p>
					: <Select value={choice.value ?? ""} disabled={moving} onValueChange={choice.onPick}>
						<SelectTrigger size="sm" className="max-w-56" aria-label={t("settings.agentAccounts.sessionAccount")}><SelectValue /></SelectTrigger>
						<SelectContent align="end">
							{choice.options.map((option) => <SelectItem key={option.id} value={option.id} textValue={option.label} disabled={option.disabled}>
								<span className="flex min-w-0 items-center gap-2">
									{/* The badge marks the account at a glance, as a local row's does; its
									    label beside it already names the account to a screen reader. */}
									<span aria-hidden="true" className="inline-flex shrink-0">
										<AccountBadge provider={session.provider} accountProvider={agentAccountProviderFor(session.provider) ?? undefined} name={option.name} email={option.email} color={option.color} letters={option.letters} />
									</span>
									<span className="truncate">{option.label}</span>
								</span>
							</SelectItem>)}
						</SelectContent>
					</Select>}
			</div>
		</div>
		{line ? <p className="mt-2 text-xs text-muted-foreground" role="status">{line}</p> : null}
		{windows.length ? <LimitMeters windows={windows} /> : null}
		{dialog}
	</section>;
}
