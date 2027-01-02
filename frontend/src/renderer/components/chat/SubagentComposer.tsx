import { useContext, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SubagentSourceContext } from "../../hooks/subagent-source";
import { activeTurn, latestPendingInteraction, providerLive, type ConversationSnapshot } from "../../types/conversation";
import { ChatComposer } from "./ChatComposer";
import { ApprovalCard, approvalAnnouncement } from "./ChatTimelineItems";
import { ElicitationDock, questionAnnouncement } from "./ElicitationDock";

/** Messages, answers and stops a subagent from the Subagents tab. */
export function SubagentComposer({ sessionId, hostId, snapshot }: {
	sessionId: string;
	hostId?: string;
	snapshot: ConversationSnapshot;
}) {
	const { t } = useTranslation();
	const turn = activeTurn(snapshot);
	const commands = useContext(SubagentSourceContext).useCommands(sessionId, hostId, turn?.id);
	const { acknowledgeAcceptedTurn, pendingAcceptedTurnId } = commands;
	// The next message can go out once this one's turn is on screen.
	const arrived = snapshot.turns.some((entry) => entry.id === pendingAcceptedTurnId) ? pendingAcceptedTurnId : undefined;
	useEffect(() => {
		if (arrived) acknowledgeAcceptedTurn(arrived);
	}, [acknowledgeAcceptedTurn, arrived]);
	const live = providerLive(snapshot);
	const approval = latestPendingInteraction(snapshot.items, "approval", turn, live);
	const question = latestPendingInteraction(snapshot.items, "user_input", turn, live);
	const harness = snapshot.harness;
	const requestAnnouncement = useMemo(
		() => (approval ? approvalAnnouncement(approval) : question ? questionAnnouncement(question, harness) : undefined),
		[approval, harness, question],
	);
	return (
		<div className="cursor-chat-composer-dock shrink-0 px-4 pb-3" data-testid="subagent-composer">
			<ChatComposer
				autoFocus={false}
				onSend={(text, _attachments, clientMessageId) => commands.send({ text, clientMessageId })}
				busy={commands.busy}
				willQueue={Boolean(turn)}
				onInterrupt={turn?.state === "running" && !turn.unclaimed ? commands.interrupt : undefined}
				stopping={commands.stoppingTurn}
				commandError={commands.error}
				emptyPlaceholder={t("chat.subagent.messagePlaceholder")}
				approval={approval ? <ApprovalCard activity={approval} onDecide={commands.resolve} busy={commands.busy} embedded /> : undefined}
				elicitation={question ? <ElicitationDock key={question.id} activity={question} harness={snapshot.harness} onResolve={commands.resolveInput} /> : undefined}
				requestAnnouncement={requestAnnouncement}
				requestAnnouncementId={(approval ?? question)?.id}
			/>
		</div>
	);
}
