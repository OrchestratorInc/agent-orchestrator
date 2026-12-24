import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ranCommand } from "../../../../../packages/shared/chat/activity-step";
import { workingPhrase, type WorkingPhrase } from "../../../../../packages/shared/orchestrator/working-phrase";
import type { ConversationActivity, ConversationItem } from "../../types/conversation";
import { WorkingMascot } from "../bots/useMascotPose";
import { WorkingSweep } from "./WorkingSweep";

export { workingPhrase, type WorkingPhrase };

/**
 * The live edge of a bot's turn in a bubbles chat: its face, moving while it
 * works, and beside it, outside any bubble, what it is doing, with the light
 * sweep the live row has in every chat. No timer, raw command or output. The row is
 * one line, as tall as a line of reply, for the whole turn, and always has words:
 * the tool call under way ("Reading a.ts"), or with nothing that specific to say a
 * phrase such as "Thinking" or "Working on it". New words replace the
 * old ones in place, at once, cut to the line, with no fade and nothing growing
 * or shrinking, so neither the face nor the chat around it moves.
 */
export function BotWorkingBubble({ face, phrase, label, resting }: {
	face: ReactNode;
	phrase?: WorkingPhrase;
	/** Said as given in place of the phrase: setup, a compaction, or the tool call under way. */
	label?: string;
	/** The bot only waits (on something, or on the reader): the face rests. */
	resting?: boolean;
}) {
	const { t } = useTranslation();
	const text = label ?? t(`bots.working.${phrase ?? "working"}`);
	return (
		<div className="flex min-w-0 items-center gap-3" role="status" aria-label={text} data-testid="bot-working-bubble" data-working={label ? "label" : (phrase ?? "working")}>
			<span aria-hidden="true" className="flex w-5 shrink-0 justify-center" data-testid="bot-working-face">
				<WorkingMascot.Provider value={resting ? "paused" : "working"}>{face}</WorkingMascot.Provider>
			</span>
			{/* The reply bubble's type and vertical padding (styles.css), so this line and a
			    line of reply stand the same height. */}
			<div className="bot-working-label chat-bubble flex min-w-0 select-none text-sm leading-body-md">
				<span className="chat-working-sweep-host min-w-0 truncate">
					<span className="text-muted-foreground">{text}</span>
					<WorkingSweep text={text} />
				</span>
			</div>
		</div>
	);
}

/** How long a bot's row keeps naming a tool call once it finished, unless a new call replaces it. */
export const BOT_CALL_HOLD_MS = 5000;

const CALL_KINDS = new Set(["command", "file_change", "mcp_tool"]);

/** Claude Code first titles a shell call with the bare command; it is named once its command line arrives. */
function namesCall(activity: ConversationActivity): boolean {
	if (!CALL_KINDS.has(activity.activityKind)) return false;
	if (activity.activityKind !== "command") return true;
	const title = activity.summary.trim();
	return Boolean(ranCommand(activity.detail)) || (title.length > 2 && title.startsWith("`") && title.endsWith("`"));
}

/**
 * The tool call a bot's row names: the one under way, and once it completes the
 * same call, in its own past tense ("Read a.ts"), for BOT_CALL_HOLD_MS, so the row
 * does not drop back to "Thinking" between calls. A newer call replaces it at once;
 * one that failed or was stopped is not held, and a shell call that is not named yet
 * leaves the last one in place. `live` is what the live row names now.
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
		const timer = window.setTimeout(() => setTick((tick) => tick + 1), Math.max(0, expiresAt - Date.now()));
		return () => window.clearTimeout(timer);
	}, [expiresAt]);
	return shown;
}
