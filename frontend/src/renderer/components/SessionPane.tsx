import { useChatViewLease } from "../hooks/useChatViewLease";
import { useReportSessionViewed } from "../hooks/useReportSessionRead";
import type { Theme } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { ComposerTakesFocusContext } from "./chat/ChatComposer";
import { SessionChatSurface } from "./chat/SessionChatSurface";
import { SessionTopbarOmit } from "./SessionTopbarPortal";
import { SplitPaneTerminal } from "./SplitView";

const WORKER_TARGET = { kind: "worker" } as const;

/**
 * Another session shown in a pane of the split on screen, such as a worker
 * beside its orchestrator: its live chat with its own composer, or its agent's
 * terminal, so it can be watched and answered without leaving this view. The
 * pane's title bar names it, so the chat's own header is left out, the
 * window's tab shortcuts stay with the chat in use, and its composer never
 * takes the caret on its own. Side chats open in the session's own view, which
 * has the inspector to show them.
 */
export function SessionPane({
	session,
	daemonReady,
	theme,
	focusRequested,
}: {
	session: WorkspaceSession;
	daemonReady: boolean;
	theme: Theme;
	/** The pane was focused: a terminal takes the keyboard. */
	focusRequested: boolean;
}) {
	// A pane off screen sits in a hidden Activity, which lets the lease go.
	useChatViewLease(session.id, session.hostId, session.mode === "chat" && !session.cloud && daemonReady);
	useReportSessionViewed(session, session.hostId);
	if (session.mode === "chat") {
		return (
			<SessionTopbarOmit>
				<ComposerTakesFocusContext.Provider value={false}>
					<SessionChatSurface key={session.id} daemonReady={daemonReady} hideHeader openDocked session={session} sideChatsHosted={false} theme={theme} welcomePrompts={false} />
				</ComposerTakesFocusContext.Provider>
			</SessionTopbarOmit>
		);
	}
	return <SplitPaneTerminal daemonReady={daemonReady} focusRequested={focusRequested} session={session} target={WORKER_TARGET} theme={theme} />;
}
