import { LoaderCircle } from "@/components/app-icons";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AccountBadge } from "./AccountBadge";
import { accountLetters } from "../lib/account-identity";
import { agentAccountChoiceOption, agentAccountProviderFor, oneRowPerLogin, useAgentAccountActions, useAgentAccountLabel, useAgentAccounts, useSessionAgentAccounts } from "../hooks/useAgentAccounts";
import { cloudAgentAccountName, CLOUD_ACCOUNT_SWITCH_HARNESSES, useCloudAgentAccountActions, useCloudAgentAccountLimits, useCloudAgentAccounts, useCloudSessionAgentAccount } from "../hooks/useCloudAgentAccounts";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { interfaceTransitionIsActive, useSessionInterfaceTransitionStatus } from "../hooks/useSessionInterfaceTransition";
import { LOCAL_HOST } from "../lib/hosts";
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
	const label = useAgentAccountLabel(shown, hostId);
	const { transition } = useSessionInterfaceTransitionStatus(shownId, hostId);
	const [message, setMessage] = useState("");
	const [confirming, setConfirming] = useState<string | null>(null);
	const accountMove = transition?.targetAccountId ? transition : undefined;
	const moving = interfaceTransitionIsActive(accountMove);
	const settledPhase = accountMove && !moving ? accountMove.phase : undefined;

	// Per session, the move whose settled binding has been read again. Kept by id rather than by
	// comparing the move's time with the read's: the move's time is the daemon's clock, and a remote
	// host's can run ahead. Keyed by session because the inspector keeps this hook across a session
	// switch, so a late reread of the previous session must not mark the current one's move.
	const [readMoves, setReadMoves] = useState<Readonly<Record<string, string>>>({});
	// The binding commits at the end of the move; reread it once the move settles.
	useEffect(() => {
		if (!settledPhase || !accountMove) return;
		const moveId = accountMove.id;
		const sessionId = session.id;
		// A failed reread still ends the wait, so the chip never stays on the target for good.
		void Promise.resolve(actions.refreshSession(sessionId)).finally(() =>
			setReadMoves((read) => (read[sessionId] === moveId ? read : { ...read, [sessionId]: moveId })));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [settledPhase, accountMove?.id, session.id]);

	// The account the session is on, as far as the chat can tell: a move's target from the moment it
	// starts, and once it completes until the saved binding is read again. Reading only the binding
	// left the composer's chip on the old account until something else reread it. A failed move falls
	// back to the binding.
	const savedId = provider ? current.data?.[provider] : undefined;
	const completedMoveUnread = settledPhase === "completed" && readMoves[session.id] !== accountMove?.id;
	const currentId = (moving || completedMoveUnread) && accountMove?.targetAccountId ? accountMove.targetAccountId : savedId;
	const providerAccounts = useMemo(() => provider ? (accounts.data ?? []).filter((account) => account.provider === provider) : [], [accounts.data, provider]);
	const options = useMemo(() => oneRowPerLogin(providerAccounts, currentId), [currentId, providerAccounts]);
	const letters = useMemo(() => accountLetters(providerAccounts), [providerAccounts]);
	const account = options.find((option) => option.id === currentId);
	const working = session.activity?.state === "active" || session.activity?.state === "blocked";
	// "Moved from … to …" answers the move; the next message makes it history.
	const messagedSinceMove = Boolean(accountMove && session.lastUserMessageAt &&
		Date.parse(session.lastUserMessageAt) > Date.parse(accountMove.updatedAt));

	const move = async (accountId: string, stopTurn = false) => {
		if (accountId === currentId) return;
		// A working agent may only be waiting on the old account's limit; moving
		// stops that turn, so ask first.
		if (working && !stopTurn) {
			setConfirming(accountId);
			return;
		}
		setConfirming(null);
		setMessage("");
		try {
			await actions.switchSession(session.id, accountId, stopTurn);
		} catch (err) {
			setMessage(err instanceof Error ? err.message : String(err));
		}
	};


	const movedFrom = settledPhase === "completed" && accountMove?.targetAccountId === currentId && !messagedSinceMove
		? label(accountMove?.sourceAccountId)
		: "";
	const movedTo = movedFrom ? label(currentId) : "";
	const status = moving
		? t("settings.agentAccounts.switching", { email: label(accountMove?.targetAccountId) })
		: movedFrom && movedFrom !== movedTo
			? t("settings.agentAccounts.moved", { from: movedFrom, to: movedTo })
			: settledPhase === "failed" || settledPhase === "recovery_required"
				? accountMove?.errorDetail || t("settings.agentAccounts.switchFailed")
				: "";

	const moveRef = useRef(move);
	moveRef.current = move;
	// A signed-in subscription or an API key account with its key takes a session;
	// the daemon refuses a move to a folder logged in some other way.
	const choice = useMemo<AccountChoice | undefined>(() => {
		if (!shown || !provider) return undefined;
		return {
			options: options.map((option) => agentAccountChoiceOption(option, options, t, letters)),
			value: currentId,
			onPick: (id) => void moveRef.current(id),
			disabled: moving || options.length < (currentId && !account ? 1 : 2),
		};
	}, [account, currentId, letters, moving, options, provider, shown, t]);

	const dialog = confirming ? <ConfirmDialog open
		title={t("settings.agentAccounts.stopAndMoveTitle")}
		description={session.activity?.state === "blocked"
			? t("settings.agentAccounts.stopAndMoveDeciding", { email: label(confirming) })
			: t("settings.agentAccounts.stopAndMoveWorking", { email: label(confirming) })}
		confirmLabel={t("settings.agentAccounts.stopAndMove")}
		onConfirm={() => void move(confirming, true)}
		onOpenChange={(open) => { if (!open) setConfirming(null); }}
	/> : null;

	const clearError = useCallback(() => setMessage(""), []);
	const loading = shown && (accounts.isLoading || current.isLoading);
	return { shown, loading, choice, account, moving, status, dialog, error: message, clearError };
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
export function useCloudSessionAccountSwitch(session: WorkspaceSession) {
	const { t } = useTranslation();
	const { agentAccounts } = useCloudOffering();
	const meUserId = useCloudMeUserId(Boolean(session.cloud));
	const orgId = session.cloud?.orgId;
	const shown = Boolean(agentAccounts && orgId && !session.isTerminated && !session.cloud?.shared &&
		CLOUD_ACCOUNT_SWITCH_HARNESSES.includes(session.provider ?? "") &&
		meUserId && session.cloud?.createdByUserId === meUserId);
	const accounts = useCloudAgentAccounts(shown);
	const current = useCloudSessionAgentAccount(shown ? orgId : undefined, shown ? session.id : undefined);
	const actions = useCloudAgentAccountActions();
	const { transition } = useSessionInterfaceTransitionStatus(shown ? session.id : undefined, orgId ? { orgId } : undefined);
	const owner = JSON.stringify([orgId, session.id]);
	const currentOwner = useRef(owner);
	const [failure, setFailure] = useState<{ owner: string; message: string }>();
	const [confirmation, setConfirmation] = useState<{ owner: string; accountId: string }>();
	const message = failure?.owner === owner ? failure.message : "";
	const confirming = confirmation?.owner === owner ? confirmation.accountId : undefined;
	useEffect(() => {
		setFailure(undefined);
		setConfirmation(undefined);
	}, [owner]);
	const accountMove = shown && transition?.targetAccountId ? transition : undefined;
	const moving = interfaceTransitionIsActive(accountMove);
	const settledPhase = accountMove && !moving ? accountMove.phase : undefined;

	// Per session, the move whose settled binding has been read again (as useSessionAccountSwitch).
	const [readMoves, setReadMoves] = useState<Readonly<Record<string, string>>>({});
	// The binding commits at the end of the move; reread it once the move settles.
	useEffect(() => {
		if (!settledPhase || !accountMove) return;
		const moveId = accountMove.id;
		const sessionId = session.id;
		// A failed reread still ends the wait, so the chip never stays on the target for good.
		void Promise.resolve(actions.refreshSession(sessionId)).finally(() =>
			setReadMoves((read) => (read[sessionId] === moveId ? read : { ...read, [sessionId]: moveId })));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [settledPhase, accountMove?.id, session.id]);

	// The account the session is on, as far as the chat can tell: a move's target from the moment it
	// starts, and once it completes until the saved binding is read again. A failed move falls back
	// to the binding.
	const savedId = current.data?.accountId;
	const completedMoveUnread = settledPhase === "completed" && readMoves[session.id] !== accountMove?.id;
	const currentId = (moving || completedMoveUnread) && accountMove?.targetAccountId ? accountMove.targetAccountId : savedId;
	const providerAccounts = useMemo(
		() => (accounts.data ?? []).filter((account) => account.agent === session.provider),
		[accounts.data, session.provider],
	);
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
	const working = session.activity?.state === "active" || session.activity?.state === "blocked";
	// "Moved from … to …" answers the move; the next message makes it history.
	const messagedSinceMove = Boolean(accountMove && session.lastUserMessageAt &&
		Date.parse(session.lastUserMessageAt) > Date.parse(accountMove.updatedAt));

	const move = async (accountId: string, stopTurn = false) => {
		if (accountId === currentId || !orgId || !shown || currentOwner.current !== owner) return;
		// A working agent may only be waiting on the old account's limit; moving
		// stops that turn, so ask first.
		if (working && !stopTurn) {
			setConfirmation({ owner, accountId });
			return;
		}
		setConfirmation(undefined);
		setFailure(undefined);
		try {
			await actions.switchSession(orgId, session.id, accountId, stopTurn, session.mode !== "chat");
		} catch (err) {
			if (currentOwner.current === owner) {
				setFailure({ owner, message: err instanceof Error ? err.message : String(err) });
			}
		}
	};
	const moveRef = useRef(move);
	// Abandoned navigation renders must not replace the committed session's handler.
	useLayoutEffect(() => {
		currentOwner.current = owner;
		moveRef.current = move;
	});

	const movedFrom = settledPhase === "completed" && accountMove?.targetAccountId === currentId && !messagedSinceMove
		? label(accountMove?.sourceAccountId)
		: "";
	const movedTo = movedFrom ? label(currentId) : "";
	const status = moving
		? t("settings.agentAccounts.switching", { email: label(accountMove?.targetAccountId) })
		: movedFrom && movedFrom !== movedTo
			? t("settings.agentAccounts.moved", { from: movedFrom, to: movedTo })
			: settledPhase === "failed" || settledPhase === "recovery_required"
				? accountMove?.errorDetail || t("settings.agentAccounts.switchFailed")
				: "";

	const choice = useMemo<AccountChoice | undefined>(() => shown ? {
		options,
		value: currentId,
		onPick: (id) => void moveRef.current(id),
		disabled: moving || options.length < (currentId && !options.some((option) => option.id === currentId) ? 1 : 2),
	} : undefined, [currentId, moving, options, shown]);

	const dialog = confirming ? <ConfirmDialog open
		title={t("settings.agentAccounts.stopAndMoveTitle")}
		description={session.activity?.state === "blocked"
			? t("settings.agentAccounts.stopAndMoveDeciding", { email: label(confirming) })
			: t("settings.agentAccounts.stopAndMoveWorking", { email: label(confirming) })}
		confirmLabel={t("settings.agentAccounts.stopAndMove")}
		onConfirm={() => void move(confirming, true)}
		onOpenChange={(open) => { if (!open) setConfirmation(undefined); }}
	/> : null;

	const clearError = useCallback(
		() => setFailure((current) => current?.owner === owner ? undefined : current),
		[owner],
	);
	const loading = shown && (accounts.isLoading || current.isLoading);
	return { shown, loading, choice, label, moving, status, dialog, error: message, clearError };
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
