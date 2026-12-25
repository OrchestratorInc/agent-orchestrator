import { memo, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatTimeCompact, formatTimeTerse } from "../lib/format-time";
import { formatQuietActivityLabel, type getSessionRowIndicator, isSessionRowWorkingIndicator } from "../lib/session-presentation";
import { cn } from "../lib/utils";
import { useSessionUnread } from "../stores/session-read-store";
import type { WorkspaceSession } from "../types/workspace";
import { SessionActivityGlyph, SessionMarkerIcon } from "./SessionMarkerGlyph";

// A row flags only what the user has something to do about, a spinner while
// its agent works (ahead of any marker), and otherwise a quiet dot. A marker that appears after the row is on screen pops in once; one already
// there on mount does not.
export function SessionStatusDot({ session, indicator }: {
	session: WorkspaceSession;
	indicator: ReturnType<typeof getSessionRowIndicator>;
}) {
	const { t } = useTranslation();
	// A working agent shows the spinner even when its PR has a state to flag:
	// the agent may be on another PR, and the hover card has the PR detail.
	// The marker returns once the agent stops.
	const working = isSessionRowWorkingIndicator(indicator);
	const marker = isSessionRowWorkingIndicator(indicator) ? null : indicator;
	const quietTitle = marker === "quiet" ? formatQuietActivityLabel(session.activity, t) : undefined;
	// Filled until the user has opened the session since it last changed.
	const unread = useSessionUnread(session);
	const previous = useRef(marker);
	const [popped, setPopped] = useState(false);
	useEffect(() => {
		if (previous.current !== marker && marker) setPopped(true);
		previous.current = marker;
	}, [marker]);
	// Rows with nothing to flag still get a quiet dot, so every title starts on
	// the same column: filled while unread, hollow once the user has read it.
	const stopped =
		session.activity?.state === "exited" || session.status === "exited" || session.status === "no_signal";
	return (
		<span
			aria-hidden="true"
			className="relative z-[1] inline-flex shrink-0 items-center justify-center px-1.5"
			data-session-quiet={quietTitle ? "" : undefined}
			title={quietTitle}
		>
			{marker ? (
				<SessionMarkerIcon
					data-session-status={session.status}
					marker={marker}
					onPopEnd={() => setPopped(false)}
					popped={popped}
				/>
			) : working ? (
				<SessionActivityGlyph
					data-session-spinner=""
					data-session-status={session.status}
					state={indicator === "fixing_ci" ? "fixing_ci" : "working"}
				/>
			) : (
				<SessionActivityGlyph
					data-session-idle={stopped ? "stopped" : "idle"}
					data-session-status={session.status}
					state={unread ? "unread" : "read"}
				/>
			)}
		</span>
	);
}

export const SessionMessageAge = memo(function SessionMessageAge({ session, inline = false }: { session: WorkspaceSession; inline?: boolean }) {
	const { t } = useTranslation();
	const at = session.lastInteractionAt ?? session.lastUserMessageAt;
	if (!at) return null;

	return (
		<time
			className={cn(
				"flex min-w-0 shrink-0 items-center whitespace-nowrap font-sans text-caption tabular-nums text-muted-foreground",
				!inline && "absolute inset-y-0 right-2 z-[1] opacity-100 focus-visible-in-session-row:opacity-0",
			)}
			data-session-message-age=""
			dateTime={at}
			title={t("shell.lastMessageAt", { time: formatTimeCompact(at) })}
		>
			{formatTimeTerse(at)}
		</time>
	);
});
