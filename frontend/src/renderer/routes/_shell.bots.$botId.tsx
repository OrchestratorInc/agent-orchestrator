import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { BotChatView } from "../components/bots/BotChatView";
import { useBotPanel } from "../hooks/useBotPanel";
import { readBotPageAhead } from "../lib/bot-navigation";

type BotSearch = { panel?: boolean };

export const Route = createFileRoute("/_shell/bots/$botId")({
	// ?panel=true opens the chat with the right panel, as onboarding and quick create do.
	validateSearch: (search: Record<string, unknown>): BotSearch => (search.panel === true || search.panel === "true" ? { panel: true } : {}),
	// The page being left (a session the bot started, say) stays up until the
	// bot's chat can draw, instead of an empty frame and then a loading chat.
	loader: {
		handler: async ({ context, params, preload }) => {
			if (!preload) await readBotPageAhead(context.queryClient, params.botId);
		},
		staleReloadMode: "blocking",
	},
	pendingMs: Number.POSITIVE_INFINITY,
	component: BotRoute,
});

function BotRoute() {
	const { botId } = Route.useParams();
	const { panel } = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const [panelOpen, setPanelOpen] = useBotPanel(botId, Boolean(panel), () => void navigate({ search: {}, replace: true }));
	return <BotChatView botId={botId} panelOpen={panelOpen} onPanelOpenChange={setPanelOpen} />;
}
