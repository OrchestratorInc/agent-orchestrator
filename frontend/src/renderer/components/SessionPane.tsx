import { waitingForSignIn } from "../lib/session-presentation";
import { AlertTriangle } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { useChatViewLease } from "../hooks/useChatViewLease";
import { ChatPROwners, useChatPROwners } from "../hooks/usePullRequestPreview";
import type { Theme } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { ComposerTakesFocusContext } from "./chat/ChatComposer";
import { SessionChatSurface } from "./chat/SessionChatSurface";
import { SessionTopbarOmit } from "./SessionTopbarPortal";
import { SplitPaneTerminal } from "./SplitView";
import { Button } from "./ui/button";

const WORKER_TARGET = { kind: "worker" } as const;

/**
 * Another session shown in a pane of the split on screen, such as a worker
 * beside its orchestrator: its live chat with its own composer, or its agent's
 * terminal, so it can be watched and answered without leaving this view. The
 * pane's title bar names it, so the chat's own header is left out, the
 * window's tab shortcuts stay with the chat in use, and its composer never
 * takes the caret on its own. Side chats open in the session's own view, which
 * has the inspector to show them. A chat the user opened in a tab beside this
 * session's is drawn here too, in its tab or a pane.
 */
export function SessionPane({
	session,
	projectSessions,
	daemonReady,
	theme,
	focusRequested,
	takesFocus = false,
	assetBaseUrl,
	onOpenFile,
	onOpenLinkInBrowser,
	onOpenTerminal,
	tabChat = false,
}: {
	session: WorkspaceSession;
	/** The sessions of its project, for the sessions a PR's hover card lists. */
	projectSessions?: readonly WorkspaceSession[];
	daemonReady: boolean;
	theme: Theme;
	/** The pane was focused: a terminal takes the keyboard. */
	focusRequested: boolean;
	/** On where it is the only chat on screen: its composer takes the caret. */
	takesFocus?: boolean;
	assetBaseUrl?: string;
	onOpenFile?: (path: string, line?: number) => void;
	onOpenLinkInBrowser?: (uri: string) => Promise<void>;
	/** Offered when the chat could not start. */
	onOpenTerminal?: () => void;
	tabChat?: boolean;
}) {
	const { t } = useTranslation();
	// A pane off screen sits in a hidden Activity, which lets the lease go.
	useChatViewLease(session.id, session.hostId, session.mode === "chat" && !session.cloud && daemonReady);
	const prOwners = useChatPROwners(session, projectSessions);
	if (session.mode !== "chat" && waitingForSignIn(session)) {
		return <div role="status" className="flex h-full items-center justify-center text-xs text-muted-foreground">{t("settings.connectors.status.needsSignIn")}</div>;
	}
	if (tabChat && session.provisionState === "failed") {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-2 bg-background px-6">
				<AlertTriangle aria-hidden="true" className="size-icon-md text-destructive" />
				<strong className="text-xs text-foreground">{t("terminal.startupFailed")}</strong>
				{session.provisionError ? <p className="max-w-sm text-center text-xs leading-relaxed text-muted-foreground">{session.provisionError}</p> : null}
				{onOpenTerminal ? <Button onClick={onOpenTerminal} size="sm" type="button" variant="secondary">{t("inspector.openTerminal")}</Button> : null}
			</div>
		);
	}
	if (session.mode === "chat") {
		return (
			<SessionTopbarOmit>
				<ComposerTakesFocusContext.Provider value={takesFocus}>
					<ChatPROwners.Provider value={prOwners}>
						<SessionChatSurface key={session.id} assetBaseUrl={assetBaseUrl} daemonReady={daemonReady} hideHeader hostId={session.hostId} onOpenFile={onOpenFile} onOpenLinkInBrowser={onOpenLinkInBrowser} openDocked session={session} sideChatsHosted={false} theme={theme} welcomePrompts={false} />
					</ChatPROwners.Provider>
				</ComposerTakesFocusContext.Provider>
			</SessionTopbarOmit>
		);
	}
	return <SplitPaneTerminal daemonReady={daemonReady} focusRequested={focusRequested} session={session} target={WORKER_TARGET} theme={theme} />;
}
