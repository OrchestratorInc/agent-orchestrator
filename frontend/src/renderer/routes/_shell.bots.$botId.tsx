import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { BotChatView } from "../components/bots/BotChatView";
import { ProjectBotView } from "../components/projectbots/ProjectBotView";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";

type BotSearch = { panel?: boolean; host?: string };

export const Route = createFileRoute("/_shell/bots/$botId")({
	// ?panel=true opens the chat with the right panel, as onboarding and quick create do.
	// ?host= names the self-hosted host of a V2 project bot.
	validateSearch: (search: Record<string, unknown>): BotSearch => ({
		...(search.panel === true || search.panel === "true" ? { panel: true } : {}),
		...(typeof search.host === "string" && search.host ? { host: search.host } : {}),
	}),
	component: BotRoute,
});

function BotRoute() {
	const { botId } = Route.useParams();
	const { panel, host } = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const mode = useOrchestratorMode();
	const onPanelOpenChange = (open: boolean) => void navigate({ search: { ...(open ? { panel: true } : {}), ...(host ? { host } : {}) }, replace: true });
	// In Orchestrator V2 a bot is a project: botId is the project's id.
	if (mode === "v2") return <ProjectBotView projectId={botId} hostId={host} panelOpen={Boolean(panel)} onPanelOpenChange={onPanelOpenChange} />;
	return <BotChatView botId={botId} panelOpen={Boolean(panel)} onPanelOpenChange={onPanelOpenChange} />;
}
