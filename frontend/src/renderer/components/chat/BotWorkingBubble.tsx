import { useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ranCommand } from "../../../../../packages/shared/chat/activity-step";
import { workingPhrase, type WorkingPhrase } from "../../../../../packages/shared/orchestrator/working-phrase";
import type { ConversationActivity, ConversationItem } from "../../types/conversation";
import { cn } from "../../lib/utils";
import { WorkingMascot } from "../bots/useMascotPose";
import { ChatEntrance, type BotRow, type BotRowWords } from "./chat-entrance";
import { WorkingSweep } from "./WorkingSweep";

export { workingPhrase, type WorkingPhrase };

/**
 * The live edge of a bot's turn in a bubbles chat: its face, moving while it
 * works, and beside it, outside any bubble, what it is doing, with the light
 * sweep the live row has in every chat. No command or output, and a time only
 * for a compaction, which has nothing else to show it is moving. The row is
 * one line, as tall as a line of reply, for the whole turn, and always has words:
 * with nothing more specific to say it is "Working on it". As the work changes, new
 * words replace the old ones in place, at once; after a send they wait, then fade in
 * (useBotWords). They are cut to the line and nothing grows or shrinks, so neither
 * the face nor the chat around it moves.
 */
export function BotWorkingBubble({ face, phrase, label, time, resting, immediate = false, enters = false }: {
	face: ReactNode;
	phrase?: WorkingPhrase;
	/** Said as given in place of the phrase: setup, or a compaction. */
	label?: string;
	/** How long the label's work has run, shown after it. */
	time?: string;
	/** The bot only waits (on something, or on the reader): the face rests. */
	resting?: boolean;
	/** These words show at once, even right after a send. */
	immediate?: boolean;
	/** The row fades in, unless it takes over from one already on screen. */
	enters?: boolean;
}) {
	const { t } = useTranslation();
	const { words: { text, working, resting: rests }, replaces, settled, sweepAt } = useBotWords({
		text: label ?? t(`bots.working.${phrase ?? "working"}`),
		working: label ? "label" : (phrase ?? "working"),
		resting: Boolean(resting),
	}, immediate);
	return (
		<div className={cn("flex min-w-0 items-center gap-3", enters && !replaces && "chat-bot-row-enter")} role="status" aria-label={text} data-testid="bot-working-bubble" data-working={working}>
			<span aria-hidden="true" className="flex w-5 shrink-0 justify-center" data-testid="bot-working-face">
				<WorkingMascot.Provider value={rests ? "paused" : "working"}>{face}</WorkingMascot.Provider>
			</span>
			{/* The reply bubble's type and vertical padding (styles.css), so this line and a
			    line of reply stand the same height. */}
			<div className="bot-working-label chat-bubble flex min-w-0 select-none text-sm leading-body-md">
				<BotWords key={settled ? "settled" : "first"} text={text} fades={settled} sweepAt={replaces ? sweepAt : undefined} />
				{time && text === label ? (
					<span aria-hidden="true" className="ml-2 shrink-0 self-center text-xs tabular-nums text-passive" data-testid="bot-working-time">
						{time}
					</span>
				) : null}
			</div>
		</div>
	);
}

/** One pass of the light sweep (chat-working-sweep in styles.css). */
const SWEEP_MS = 2400;

/** `sweepAt`: when the replaced row's sweep began, to carry it on from there. */
function BotWords({ text, fades, sweepAt }: { text: string; fades: boolean; sweepAt?: number }) {
	const [sweepDelay] = useState(() => sweepAt === undefined ? undefined : `${-((Date.now() - sweepAt) % SWEEP_MS)}ms`);
	return (
		<span className={cn("chat-working-sweep-host min-w-0 truncate", fades && "chat-bot-words-enter")} title={text} style={{ "--sweep-delay": sweepDelay } as CSSProperties}>
			<span className="text-muted-foreground">{text}</span>
			<WorkingSweep text={text} />
		</span>
	);
}

/** How long a bot's row keeps its words after a send. */
export const BOT_SEND_HOLD_MS = 1500;

/**
 * The words a bot's row shows. A send opens a new part of the chat, so the row is
 * mounted again under the message with nothing done there yet: "Thinking". A row that
 * replaces one still on screen keeps that one's words for BOT_SEND_HOLD_MS, then fades
 * once to what is true by then. More sends in that time neither restart nor extend it.
 */
function useBotWords(now: BotRowWords, immediate: boolean): { words: BotRowWords; replaces: boolean; settled: boolean; sweepAt: number } {
	const gate = useContext(ChatEntrance);
	const [above] = useState(() => [...(gate?.botRows ?? [])].at(-1));
	const [state, setState] = useState<{ settled: boolean; held?: BotRowWords; until?: number }>(() => {
		if (!above || above.immediate || immediate) return { settled: false };
		const hold = gate?.botHold;
		return hold && hold.until > Date.now()
			? { settled: false, held: hold.words, until: hold.until }
			: { settled: false, held: above.words, until: Date.now() + BOT_SEND_HOLD_MS };
	});
	const [row] = useState<BotRow>(() => ({ words: state.held ?? now, immediate, sweepAt: above?.sweepAt ?? Date.now() }));
	if (immediate && (state.held || state.settled)) setState({ settled: false });
	const held = immediate ? undefined : state.held;
	const until = held && state.until;
	const { text, working, resting } = held ?? now;
	useLayoutEffect(() => {
		row.words = { text, working, resting };
		row.immediate = immediate;
		if (!gate) return;
		if (immediate) gate.botHold = undefined;
		else if (until !== undefined) gate.botHold = { words: row.words, until };
	}, [gate, row, text, working, resting, immediate, until]);
	useLayoutEffect(() => {
		if (!gate) return;
		// A row that replaces none starts fresh: a wait left by an earlier turn is not its own.
		if (!above) gate.botHold = undefined;
		gate.botRows.add(row);
		for (const hide of gate.leavingRows) hide();
		return () => void gate.botRows.delete(row);
	}, [gate, above, row]);
	const changes = Boolean(held) && held?.text !== now.text;
	useEffect(() => {
		if (until === undefined) return;
		const timer = window.setTimeout(() => setState({ settled: changes }), Math.max(0, until - Date.now()));
		return () => window.clearTimeout(timer);
	}, [until, changes]);
	return { words: held ?? now, replaces: Boolean(above), settled: state.settled, sweepAt: row.sweepAt };
}

/** How long a bot's row keeps following a tool call once it finished, unless a new call replaces it. */
export const BOT_CALL_HOLD_MS = 5000;

const CALL_KINDS = new Set(["command", "file_change", "mcp_tool"]);

/** Claude Code first titles a shell call with the bare command; it counts once its command line arrives. */
function namesCall(activity: ConversationActivity): boolean {
	if (!CALL_KINDS.has(activity.activityKind)) return false;
	if (activity.activityKind !== "command") return true;
	const title = activity.summary.trim();
	return Boolean(ranCommand(activity.detail)) || (title.length > 2 && title.startsWith("`") && title.endsWith("`"));
}

/**
 * The tool call a bot's row follows: the one under way, and once it completes the
 * same call for BOT_CALL_HOLD_MS, so the row does not drop back to "Thinking"
 * between calls. A newer call replaces it at once; one that failed or was stopped
 * is not held, and a shell call without its command line yet leaves the last one
 * in place. `live` is what the live row names now.
 */
export function useBotCall(items: readonly ConversationItem[], live: ConversationActivity | undefined): ConversationActivity | undefined {
	const [, setTick] = useState(0);
	const memory = useRef<{ id: string; doneAt?: number } | undefined>(undefined);
	if (live && live.id !== memory.current?.id && namesCall(live)) memory.current = { id: live.id };
	const held = memory.current;
	const call = !held
		? undefined
		: live?.id === held.id
			? live
			: items.find((item): item is ConversationActivity => item.kind === "activity" && item.id === held.id);
	let doneAt: number | undefined;
	if (held && call && call.status !== "running" && call.status !== "pending") {
		held.doneAt ??= Date.now();
		doneAt = held.doneAt;
	} else if (held) {
		held.doneAt = undefined;
	}
	const shown = call && (doneAt === undefined || (call.status === "completed" && Date.now() - doneAt < BOT_CALL_HOLD_MS)) ? call : undefined;
	const expiresAt = shown && doneAt !== undefined ? doneAt + BOT_CALL_HOLD_MS : undefined;
	useEffect(() => {
		if (expiresAt === undefined) return;
		const timer = window.setTimeout(() => setTick((tick) => tick + 1), Math.max(0, expiresAt - Date.now()) + 20);
		return () => window.clearTimeout(timer);
	}, [expiresAt]);
	return shown;
}
