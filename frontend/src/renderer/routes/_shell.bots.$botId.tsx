import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { BotChatView } from "../components/bots/BotChatView";

type BotSearch = { panel?: boolean };

export const Route = createFileRoute("/_shell/bots/$botId")({
	// ?panel=true opens the chat with the right panel, as onboarding and quick create do.
	validateSearch: (search: Record<string, unknown>): BotSearch => (search.panel === true || search.panel === "true" ? { panel: true } : {}),
	component: BotRoute,
});

function BotRoute() {
	const { botId } = Route.useParams();
	const { panel } = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const onPanelOpenChange = (open: boolean) => void navigate({ search: open ? { panel: true } : {}, replace: true });
	return <BotChatView botId={botId} panelOpen={Boolean(panel)} onPanelOpenChange={onPanelOpenChange} />;
}
