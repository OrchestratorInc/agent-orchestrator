import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderPlus } from "@/components/app-icons";
import type { components } from "../../../api/schema";
import { useAgentReadinessQuery } from "../../hooks/useAgentReadinessQuery";
import { seedOpeningLocalEcho } from "../../hooks/useConversation";
import { workspaceQueryKey, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { buildRankedAgentOptions, DEFAULT_AGENT_PRIORITY_RANK, isReadyAgent } from "../../lib/agent-select-options";
import { apiClient, apiErrorCode } from "../../lib/api-client";
import { writeChatComposerText } from "../../lib/chat-drafts";
import { closeIntroChat, getIntroChat, INTRO_CHAT_DRAFT_ID as DRAFT_ID, INTRO_CHAT_DRAFT_SCOPE as DRAFT_SCOPE, noteIntroChatMounted, setIntroChatHighlightHandler, updateIntroChat, useIntroChat } from "../../lib/intro-chat";
import { typedLengthBucket } from "../../lib/onboarding-telemetry-schema";
import { reportOnboardingStep } from "../../lib/onboarding-telemetry";
import { readProjectDefaults } from "../../lib/project-defaults";
import { isChatPreflightCode, spawnOrchestrator } from "../../lib/spawn-orchestrator";
import { captureRendererEvent } from "../../lib/telemetry";
import { useUiStore } from "../../stores/ui-store";
import type { ConversationItem, ConversationSnapshot } from "../../types/conversation";
import { CLOUD_PROJECT_KIND, STANDALONE_PROJECT_KIND } from "../../types/workspace";
import { ChatWorkspace } from "../chat/ChatWorkspace";
import { startingConversationSnapshot } from "../chat/OrchestratorStartingChat";
import { SessionChatSurface } from "../chat/SessionChatSurface";
import { Button } from "../ui/button";
import { openAddProjectForFunnel, setFunnelEntry } from "./FirstTaskFunnel";

// The chat-first onboarding test's chat (docs/onboarding.md): Home after setup,
// for installs in the `chat` variant, drawn with the app's own chat. Before
// anything is sent it is the New chat surface: the opening question as its
// heading and a prefilled question in the chat box. The first message starts a standalone
// agent on the onboarding guide (backend session_manager/onboarding_guide.md),
// and from then the page is that session's real chat. The app writes no replies
// of its own; the agent outlines the sidebar's add-project button
// (`ao app highlight`) when it suggests starting.

type Harness = components["schemas"]["SpawnSessionRequest"]["harness"];

export function IntroChat() {
	const { t } = useTranslation();
	const chat = useIntroChat();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const workspaces = useWorkspaceQuery().data;
	const agents = useAgentReadinessQuery().data?.agents;

	const localProjects = useMemo(
		() => workspaces?.filter((project) => project.kind !== STANDALONE_PROJECT_KIND && project.kind !== CLOUD_PROJECT_KIND) ?? null,
		[workspaces],
	);
	const session = useMemo(
		() => (chat.sessionId ? workspaces?.flatMap((project) => project.sessions).find((candidate) => candidate.id === chat.sessionId) : undefined),
		[chat.sessionId, workspaces],
	);
	const knownProjects = useRef<Set<string> | null>(null);
	// Remounts the chat box so it reads a question put back after a failed start.
	const [composerKey, setComposerKey] = useState(0);

	useEffect(() => noteIntroChatMounted(), []);
	// A click on the add-project button the chat (or its agent) outlined starts the first project from the chat.
	useEffect(() => {
		setIntroChatHighlightHandler((target) => {
			if (target === "add-project") setFunnelEntry("chat");
		});
		return () => setIntroChatHighlightHandler(null);
	}, []);
	useEffect(() => {
		reportOnboardingStep("intro_chat", "viewed");
	}, []);

	// A project added while the chat is up ends it. The Add Project flow lands
	// on the project's orchestrator by itself; a project the agent added with
	// `ao project add` gets its orchestrator started here and opened.
	useEffect(() => {
		if (!localProjects) return;
		if (knownProjects.current === null) {
			knownProjects.current = new Set(localProjects.map((project) => project.id));
			return;
		}
		const added = localProjects.find((project) => !knownProjects.current?.has(project.id));
		if (!added) return;
		knownProjects.current.add(added.id);
		// Added through Add Project: the funnel closes the chat and the flow lands on the orchestrator.
		if (useUiStore.getState().projectCreationPending || !getIntroChat().open) return;
		setFunnelEntry("chat_agent");
		reportOnboardingStep("intro_chat", "completed");
		closeIntroChat();
		void spawnOrchestrator(added.id, "project_add")
			.then((sessionId) => navigate({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: added.id, sessionId } }))
			.catch(() => navigate({ to: "/projects/$projectId", params: { projectId: added.id } }));
	}, [localProjects, navigate]);

	const harness = (): string => {
		const picked = readProjectDefaults()?.workerAgent;
		if (picked) return picked;
		return buildRankedAgentOptions({ agents, priorityRank: DEFAULT_AGENT_PRIORITY_RANK, fallbackAgents: [] }).find(isReadyAgent)?.id ?? "";
	};

	// The first message starts the agent; later ones go through its own chat box.
	const startAgent = async (text: string, clientMessageId: string = crypto.randomUUID()) => {
		const current = getIntroChat();
		if (current.sessionId || current.starting) return;
		const index = current.messagesSent + 1;
		if (index === 1) {
			void captureRendererEvent("ao.onboarding.chat_problem_picked", { typed_length_bucket: typedLengthBucket(text.length) });
		} else {
			void captureRendererEvent("ao.onboarding.chat_message_sent", { message_index: index, typed_length_bucket: typedLengthBucket(text.length) });
		}
		const pendingStart = current.pendingStart?.text === text ? current.pendingStart : { text, id: crypto.randomUUID() };
		updateIntroChat({ messagesSent: index, starting: text, pendingStart });
		const started = Date.now();
		const agent = harness();
		// The agent did not start: the message goes back into the chat box to send again.
		const fail = (errorCode: string) => {
			void captureRendererEvent("ao.onboarding.chat_reply_failed", { error_code: errorCode, harness: agent, duration_ms: Date.now() - started });
			const detail = errorCode === "CHAT_AUTH_REQUIRED" || errorCode === "AGENT_AUTH_REQUIRED" ? t("inspector.resumeAuthRequired") : undefined;
			useUiStore.getState().showGlobalToast(t("cloud.startupError.title"), detail, "error");
			// The agent picked in setup cannot run a chat, and would refuse every retry: the old landing.
			if (isChatPreflightCode(errorCode) && errorCode !== "CHAT_AUTH_REQUIRED") {
				reportOnboardingStep("intro_chat", "abandoned");
				closeIntroChat();
				openAddProjectForFunnel();
				return;
			}
			updateIntroChat({ starting: undefined });
			writeChatComposerText(DRAFT_SCOPE, text);
			setComposerKey((key) => key + 1);
		};
		let sessionId: string | undefined;
		let errorCode: string | undefined;
		try {
			const { data, error } = await apiClient.POST("/api/v1/sessions", {
				body: {
					kind: "worker",
					mode: "chat",
					requestedOutput: "onboarding",
					clientRequestId: pendingStart.id,
					displayName: t("introChat.sessionName"),
					prompt: text,
					...(agent ? { harness: agent as Harness } : {}),
				},
			});
			sessionId = data?.session.id;
			if (error || !sessionId) errorCode = apiErrorCode(error) ?? "SPAWN_FAILED";
			// The daemon answered: the next send is a new request.
			updateIntroChat({ pendingStart: undefined });
		} catch {
			errorCode = "SPAWN_FAILED";
		}
		if (!getIntroChat().open) return;
		if (errorCode || !sessionId) {
			fail(errorCode ?? "SPAWN_FAILED");
			return;
		}
		// The session's chat shows the message from its first frame, as New chat does.
		seedOpeningLocalEcho(queryClient, sessionId, undefined, { clientMessageId, text, createdAt: new Date().toISOString() });
		updateIntroChat({ sessionId, harness: agent, starting: undefined });
		await queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
	};

	const agentId = chat.harness || harness() || "claude-code";
	const snapshot = useMemo<ConversationSnapshot>(() => {
		// The first message, while its agent starts.
		const items = (chat.starting ? [{ kind: "message", id: "intro-0", sequence: 1, revision: 0, role: "user", origin: "human", text: chat.starting, streaming: false }] : []) as ConversationItem[];
		return { ...startingConversationSnapshot(DRAFT_ID, agentId), controller: { state: "ready" }, items, latestSequence: items.length };
	}, [agentId, chat.starting]);

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col" data-telemetry-surface="intro_chat">
			{session ? (
				<SessionChatSurface
					key={session.id}
					session={session}
					welcomePrompts={false}
				/>
			) : (
				<ChatWorkspace
					key={composerKey}
					snapshot={snapshot}
					uiSessionId={DRAFT_ID}
					sessionRole="worker"
					sessionTitle={t("introChat.title")}
					hideHeader
					centerInWindow
					parkUnsentSends={false}
					welcomeHeading={t("introChat.opening")}
					welcomePrompts={false}
					welcomeLead={
						<Button
							type="button"
							variant="outline"
							shape="pill"
							disabled={Boolean(chat.starting)}
							onClick={() => {
								setFunnelEntry("chat");
								useUiStore.getState().requestCreateProject();
							}}
						>
							<FolderPlus aria-hidden="true" className="size-icon-sm shrink-0" />
							<span className="whitespace-nowrap">{t("introChat.addProject")}</span>
						</Button>
					}
					busy={Boolean(chat.starting || chat.sessionId)}
					onSend={(text, _attachments, clientMessageId) => startAgent(text, clientMessageId)}
				/>
			)}
		</div>
	);
}
