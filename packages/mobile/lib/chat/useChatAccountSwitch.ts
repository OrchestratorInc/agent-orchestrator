import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert } from "react-native";
import { agentAccountLabel, agentAccountUsable, moveSessionAgentAccount, oneRowPerLogin, useAgentAccounts } from "../agentAccounts";
import type { ServerConfig } from "../config";
import type { SessionInterfaceTransition } from "./api";
import { haptics } from "../haptics";
import { wheelAccounts } from "../model-wheel-accounts";
import { isUnreachableError, userFacingError } from "../connectionError";
import type { InterfaceTransitionRecheck } from "../session/useInterfaceTransition";
import { agentName } from "./useChatModelWheel";

type AccountMove = { id: string; targetAccountId?: string };

/** How long until the chat, or a move whose answer was lost, is read again when the machine did not answer. */
export const MOVE_READ_RETRY_MS = 3_000;

/** Whether a move is restarting the agent. A finished one counts until the chat is read again: the copy on screen can still say the old agent stopped. */
export function useAccountMoveRestarting(move: AccountMove | undefined, moving: boolean, readChat: () => Promise<boolean>): boolean {
	const movingId = moving ? move?.id : undefined;
	const [watchedId, setWatchedId] = useState<string>();
	useEffect(() => { if (movingId) setWatchedId(movingId); }, [movingId]);
	const finished = !moving && move !== undefined && move.id === watchedId;
	const latestRead = useRef(readChat);
	useEffect(() => { latestRead.current = readChat; });
	useEffect(() => {
		if (!finished) return;
		let current = true;
		let retry: ReturnType<typeof setTimeout> | undefined;
		const read = async () => {
			const answered = await latestRead.current().catch(() => false);
			if (!current) return;
			if (answered) setWatchedId(undefined);
			else retry = setTimeout(() => void read(), MOVE_READ_RETRY_MS);
		};
		void read();
		return () => {
			current = false;
			clearTimeout(retry);
		};
	}, [finished]);
	return moving || finished;
}

/** The account a chat's agent runs on, and the move to another one. */
export function useChatAccountSwitch({ cfg, hostId, sessionId, harness, terminated, move, moving, turnActive, turnWaiting, messagesQueued, adopt, refresh }: {
	cfg: ServerConfig | null;
	hostId: string | null | undefined;
	sessionId: string;
	harness: string;
	terminated: boolean;
	/** The session's latest account move, settled or not. */
	move?: AccountMove;
	moving: boolean;
	turnActive: boolean;
	turnWaiting: boolean;
	messagesQueued: boolean;
	adopt: (transition: SessionInterfaceTransition) => void;
	refresh: () => Promise<InterfaceTransitionRecheck | undefined>;
}) {
	// Reread the binding once a move settles: it commits at the end of the move.
	const { accounts, current: bound, reload } = useAgentAccounts(cfg, terminated ? undefined : harness, sessionId, moving ? undefined : move?.id);
	const machine = hostId || cfg?.hostId || (cfg && `${cfg.host}:${cfg.httpPort}`);
	const chat = useMemo(() => ({ machine, sessionId, harness, terminated }), [machine, sessionId, harness, terminated]);
	const [asked, setAsked] = useState<{ chat: typeof chat; accountId: string }>();
	const inFlight = useRef<typeof asked>(undefined);
	const starting = asked?.chat === chat ? asked.accountId : undefined;
	const target = moving ? move?.targetAccountId : starting;
	const current = target ?? bound;
	const peers = useMemo(() => oneRowPerLogin(accounts, current), [accounts, current]);
	const nameOf = useCallback((id: string | undefined) => {
		const account = accounts.find((candidate) => candidate.id === id);
		return account ? agentAccountLabel(account, peers) : undefined;
	}, [accounts, peers]);
	const switching = target ? nameOf(target) ?? "another account" : undefined;

	// The screen is reused for the next chat, which must not take this one's answer.
	const route = JSON.stringify(cfg);
	const state = { chat, route, refresh, accounts, current, moving };
	const latest = useRef<typeof state | undefined>(state);
	useEffect(() => {
		latest.current = state;
		return () => { latest.current = undefined; };
	});
	/** Reads the status until the machine says whether the move started. Undefined once another chat is open. */
	const moveStarted = async (accountId: string, previousMove: string | undefined): Promise<boolean | undefined> => {
		for (;;) {
			const read = await latest.current?.refresh();
			if (latest.current?.chat !== chat) return undefined;
			if (read?.ok && !read.stale) {
				const found = read.status.transition;
				return found?.targetAccountId === accountId && found.id !== previousMove;
			}
			if (read && !read.stale && !read.ok && read.status !== undefined && read.status < 500) return false;
			await new Promise((resolve) => setTimeout(resolve, MOVE_READ_RETRY_MS));
			if (latest.current?.chat !== chat) return undefined;
		}
	};
	const start = async (accountId: string, stopTurn: boolean) => {
		const live = latest.current;
		if (!cfg || terminated || live?.chat !== chat || live.route !== route || live.moving || inFlight.current?.chat === chat) return;
		if (accountId === live.current || !live.accounts.some((account) => account.id === accountId && agentAccountUsable(account))) return;
		const previousMove = move?.id;
		const request = { chat, accountId };
		inFlight.current = request;
		setAsked(request);
		const answered = () => {
			if (inFlight.current !== request) return;
			inFlight.current = undefined;
			setAsked(undefined);
		};
		try {
			const started = await moveSessionAgentAccount(cfg, sessionId, accountId, stopTurn);
			if (latest.current?.chat !== chat) return;
			if (latest.current.route !== route) {
				await latest.current.refresh();
				return;
			}
			if (started) {
				adopt(started);
				answered();
			}
			await refresh();
		} catch (cause) {
			if (latest.current?.chat !== chat || latest.current.route !== route || inFlight.current !== request) return;
			if (isUnreachableError(cause) && await moveStarted(accountId, previousMove) !== false) return;
			Alert.alert("Couldn't switch account", userFacingError(cause));
		} finally {
			answered();
		}
	};
	const pick = (accountId: string) => {
		if (target || accountId === bound) return;
		if (!turnActive) {
			void start(accountId, false);
			return;
		}
		haptics.warning();
		const agent = agentName(harness);
		const account = nameOf(accountId) ?? "that account";
		Alert.alert(
			turnWaiting ? `${agent} is waiting for you` : `${agent} is still working`,
			turnWaiting
				? `Switching to ${account} after this turn waits for your answer. Stopping cancels the turn${messagesQueued ? " and your queued messages" : ""}.`
				: `Switch to ${account}?${messagesQueued ? " Stopping also cancels your queued messages." : ""}`,
			[
				{ text: "Cancel", style: "cancel" },
				{ text: "Switch after this turn", onPress: () => void start(accountId, false) },
				{ text: "Stop and switch now", style: "destructive", onPress: () => void start(accountId, true) },
			],
		);
	};
	const latestPick = useRef(pick);
	useEffect(() => { latestPick.current = pick; });
	const choose = useCallback((accountId: string) => {
		if (latest.current?.chat === chat) latestPick.current(accountId);
	}, [chat]);
	const readAgain = useCallback(() => void reload().catch(() => undefined), [reload]);
	const wheel = useMemo(
		() => wheelAccounts({ agent: harness, accounts, selected: current, onPick: choose, onOpen: readAgain }),
		[accounts, choose, current, harness, readAgain],
	);

	return {
		accounts,
		current,
		reload,
		choose,
		wheel,
		/** The account being switched to, by name, from the tap until the move settles. */
		switching,
		name: nameOf(current),
		nameOf,
		canMove: peers.some((account) => agentAccountUsable(account) && account.id !== current),
	};
}
