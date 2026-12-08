import { LoaderCircle } from "@/components/app-icons";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AccountBadge } from "./AccountBadge";
import { accountLetters } from "../lib/account-identity";
import { agentAccountChoiceOption, agentAccountProviderFor, oneRowPerLogin, useAgentAccountActions, useAgentAccountLabel, useAgentAccounts, useSessionAgentAccounts } from "../hooks/useAgentAccounts";
import { cloudAgentAccountName, CLOUD_ACCOUNT_SWITCH_HARNESSES, useCloudAgentAccountActions, useCloudAgentAccounts, useCloudSessionAgentAccount } from "../hooks/useCloudAgentAccounts";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { interfaceTransitionIsActive, type SessionInterfaceTransition, useSessionInterfaceTransitionStatus } from "../hooks/useSessionInterfaceTransition";
import { LOCAL_HOST } from "../lib/hosts";
import type { WorkspaceSession } from "../types/workspace";
import type { AccountChoice } from "./chat/AgentSwitchPicker";
import { ConfirmDialog } from "./ConfirmDialog";
import { AccountLimits } from "./settings/AgentAccountsSection";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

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


	const status = moving
		? t("settings.agentAccounts.switching", { email: label(accountMove?.targetAccountId) })
		: settledPhase === "completed" && accountMove?.targetAccountId === currentId && !messagedSinceMove
			? t("settings.agentAccounts.moved", { from: label(accountMove?.sourceAccountId), to: label(currentId) })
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
			disabled: moving || options.length < 2,
		};
	}, [currentId, letters, moving, options, provider, shown, t]);

	const dialog = confirming ? <ConfirmDialog open
		title={t("settings.agentAccounts.stopAndMoveTitle")}
		description={session.activity?.state === "blocked"
			? t("settings.agentAccounts.stopAndMoveDeciding", { email: label(confirming) })
			: t("settings.agentAccounts.stopAndMoveWorking", { email: label(confirming) })}
		confirmLabel={t("settings.agentAccounts.stopAndMove")}
		onConfirm={() => void move(confirming, true)}
		onOpenChange={(open) => { if (!open) setConfirming(null); }}
	/> : null;

	return { shown, choice, account, moving, status, dialog, error: message, clearError: () => setMessage("") };
}

/** The account the session's agent runs under, its limits, and the move to
 * another account. A Cloud session reads its creator's Cloud accounts; a local
 * or remote-host one the daemon's. */
export function SessionAccountSummary({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	return session.cloud ? <CloudSessionAccountSummary session={session} orgId={session.cloud.orgId} /> : <LocalSessionAccountSummary session={session} hostId={hostId} />;
}

function LocalSessionAccountSummary({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	const { t } = useTranslation();
	const { shown, choice, account, moving, status, dialog, error } = useSessionAccountSwitch(session, hostId ?? session.hostId);
	if (!shown || !choice) return null;

	return <section className="mt-3 border-t border-(--color-border-settings-input) pt-3" data-testid="session-account-summary">
		<div className="flex items-center justify-between gap-3">
			<p className="text-xs text-muted-foreground">{t("settings.agentAccounts.sessionAccount")}</p>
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

function CloudSessionAccountSummary({ session, orgId }: { session: WorkspaceSession; orgId: string }) {
	const { t } = useTranslation();
	const { agentAccounts } = useCloudOffering();
	const meUserId = useCloudMeUserId();
	// The accounts are the creator's own: only they can see the session's or move it.
	const shown = agentAccounts && !session.isTerminated && !session.cloud?.shared &&
		CLOUD_ACCOUNT_SWITCH_HARNESSES.includes(session.provider ?? "") &&
		Boolean(meUserId) && session.cloud?.createdByUserId === meUserId;
	const accounts = useCloudAgentAccounts(shown);
	const current = useCloudSessionAgentAccount(shown ? orgId : undefined, shown ? session.id : undefined);
	const actions = useCloudAgentAccountActions();
	const { transition } = useSessionInterfaceTransitionStatus(shown ? session.id : undefined, { orgId });

	if (!shown) return null;
	const options = (accounts.data ?? []).filter((account) => account.agent === session.provider);
	const label = (id: string | undefined) => {
		const account = accounts.data?.find((candidate) => candidate.id === id);
		return account ? cloudAgentAccountName(account, t) : t("settings.agentAccounts.removedAccount");
	};
	return <SessionAccountPicker
		session={session}
		transition={transition}
		currentId={current.data?.accountId}
		// An account that stopped working cannot take the session; the control plane refuses it.
		options={options.map((option) => ({ id: option.id, name: cloudAgentAccountName(option, t), selectable: option.validationState === "valid" }))}
		label={label}
		limits={null}
		onMove={(accountId, stopTurn) => actions.switchSession(orgId, session.id, accountId, stopTurn, session.mode !== "chat")}
		onSettled={() => void actions.refreshSession(session.id)}
	/>;
}

function SessionAccountPicker({ session, transition, currentId, options, label, limits, onMove, onSettled }: {
	session: WorkspaceSession;
	transition: SessionInterfaceTransition | undefined;
	currentId: string | undefined;
	options: { id: string; name: string; selectable: boolean }[];
	label: (id: string | undefined) => string;
	limits: ReactNode;
	onMove: (accountId: string, stopTurn: boolean) => Promise<unknown>;
	onSettled: () => void;
}) {
	const { t } = useTranslation();
	const [message, setMessage] = useState("");
	const [confirming, setConfirming] = useState<string | null>(null);
	const accountMove = transition?.targetAccountId ? transition : undefined;
	const moving = interfaceTransitionIsActive(accountMove);
	const settledPhase = accountMove && !moving ? accountMove.phase : undefined;

	// The binding commits at the end of the move; reread it once the move settles.
	useEffect(() => {
		if (settledPhase) onSettled();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [settledPhase, accountMove?.id, session.id]);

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
			await onMove(accountId, stopTurn);
		} catch (err) {
			setMessage(err instanceof Error ? err.message : String(err));
		}
	};

	const status = moving
		? t("settings.agentAccounts.switching", { email: label(accountMove?.targetAccountId) })
		: settledPhase === "completed" && accountMove?.targetAccountId === currentId && !messagedSinceMove
			? t("settings.agentAccounts.moved", { from: label(accountMove?.sourceAccountId), to: label(currentId) })
			: settledPhase === "failed" || settledPhase === "recovery_required"
				? accountMove?.errorDetail || t("settings.agentAccounts.switchFailed")
				: message;

	return <section className="mt-3 border-t border-(--color-border-settings-input) pt-3" data-testid="session-account-summary">
		<div className="flex items-center justify-between gap-3">
			<p className="text-xs text-muted-foreground">{t("settings.agentAccounts.sessionAccount")}</p>
			<div className="flex min-w-0 items-center gap-2">
				{moving ? <LoaderCircle className="size-icon-sm animate-spin text-muted-foreground" aria-hidden="true" /> : null}
				{options.length < 2
					? <p className="max-w-56 truncate text-sm text-secondary-foreground">{options.find((option) => option.id === currentId)?.name}</p>
					: <Select value={currentId ?? ""} disabled={moving} onValueChange={(value) => void move(value)}>
						<SelectTrigger size="sm" className="max-w-56" aria-label={t("settings.agentAccounts.sessionAccount")}><SelectValue /></SelectTrigger>
						<SelectContent align="end">
							{options.map((option) => <SelectItem key={option.id} value={option.id} disabled={!option.selectable}>{option.name}</SelectItem>)}
						</SelectContent>
					</Select>}
			</div>
		</div>
		{status ? <p className="mt-2 text-xs text-muted-foreground" role="status">{status}</p> : null}
		{limits}
		{confirming ? <ConfirmDialog open
			title={t("settings.agentAccounts.stopAndMoveTitle")}
			description={session.activity?.state === "blocked"
				? t("settings.agentAccounts.stopAndMoveDeciding", { email: label(confirming) })
				: t("settings.agentAccounts.stopAndMoveWorking", { email: label(confirming) })}
			confirmLabel={t("settings.agentAccounts.stopAndMove")}
			onConfirm={() => void move(confirming, true)}
			onOpenChange={(open) => { if (!open) setConfirming(null); }}
		/> : null}
	</section>;
}
