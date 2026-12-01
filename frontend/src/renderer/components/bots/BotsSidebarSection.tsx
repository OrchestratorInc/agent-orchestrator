import { useNavigate, useRouterState } from "@tanstack/react-router";
import { Plus, Trash2 } from "@/components/app-icons";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStartBotCreation } from "../../hooks/useBotCreation";
import { type Bot, useBotLastMessage, useBots } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { formatBotRowTime } from "../../lib/bots";
import { cn } from "../../lib/utils";
import { NavRowHighlight } from "../NavRowHighlight";
import { Button } from "../ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "../ui/context-menu";
import { actionMenuDestructiveItemClass } from "../ui/menu-styles";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { BotMascot } from "./BotMascot";
import { DeleteBotDialog } from "./DeleteBotDialog";

/** What the sidebar's own section header takes, so this section's header matches the others. */
export type BotsSectionHeaderProps = {
	label: string;
	open: boolean;
	onToggle: () => void;
	trailing: ReactNode;
};

const OPEN_STORAGE_KEY = "ao.sidebar.bots-open";

function readOpen(): boolean {
	try {
		return window.localStorage?.getItem(OPEN_STORAGE_KEY) !== "false";
	} catch {
		return true;
	}
}

function saveOpen(open: boolean) {
	try {
		window.localStorage?.setItem(OPEN_STORAGE_KEY, String(open));
	} catch {}
}

/**
 * The sidebar's Bots section: one row per bot (mascot in its colour, name,
 * the newest line of its chat and when it came) and the + that starts a new
 * bot. Nothing renders while Bots Experience is off.
 */
export function BotsSidebarSection({ renderHeader }: { renderHeader: (props: BotsSectionHeaderProps) => ReactNode }) {
	const enabled = useBotsExperience();
	if (!enabled) return null;
	return <BotsSection renderHeader={renderHeader} />;
}

function BotsSection({ renderHeader }: { renderHeader: (props: BotsSectionHeaderProps) => ReactNode }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(readOpen);
	const bots = useBots();
	const { start, pending } = useStartBotCreation();
	const activeBotId = useRouterState({
		select: (state) => /^\/bots\/([^/]+)$/.exec(state.location.pathname)?.[1],
	});
	const list = bots.data ?? [];

	return (
		<div
			className="sidebar-expanded-chrome mb-2 flex min-h-0 shrink-0 flex-col group-data-[collapsible=icon]:hidden"
			data-bots-section=""
		>
			<div className="shrink-0">
				{renderHeader({
					label: t("bots.sidebar.title"),
					open,
					onToggle: () => {
						setOpen(!open);
						saveOpen(!open);
					},
					trailing: (
						<Tooltip>
							<TooltipTrigger asChild>
								<span className="inline-flex">
									<Button
										size="icon-xs"
										variant="quiet"
										data-telemetry-id="sidebar.new_bot"
										aria-label={t("bots.palette.new")}
										className="sidebar-icon-action [&_svg]:size-icon-md"
										disabled={pending}
										onClick={() => void start()}
										type="button"
									>
										<Plus aria-hidden="true" />
									</Button>
								</span>
							</TooltipTrigger>
							<TooltipContent>{t("bots.palette.new")}</TooltipContent>
						</Tooltip>
					),
				})}
			</div>
			{open && list.length > 0 ? (
				<ul className="flex flex-col gap-0.5 py-0.5" data-testid="sidebar-bots-list">
					{list.map((bot) => (
						<BotRow key={bot.id} bot={bot} active={bot.id === activeBotId} />
					))}
				</ul>
			) : null}
		</div>
	);
}

function BotRow({ bot, active }: { bot: Bot; active: boolean }) {
	const { t, i18n } = useTranslation();
	const navigate = useNavigate();
	const [deleting, setDeleting] = useState(false);
	const last = useBotLastMessage(bot.homeSessionId).data;
	const time = last ? formatBotRowTime(last.at, new Date(), i18n.language) : "";
	const preview = last ? (last.fromUser ? t("bots.sidebar.fromYou", { text: last.text }) : last.text) : "";

	return (
		<li>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div
						className={cn(
							"group/nav-row relative flex w-full items-center rounded-lg text-muted-foreground hover:text-foreground",
							active && "text-foreground",
						)}
						data-bot-row=""
					>
						<NavRowHighlight active={active} />
						<Pressable
							aria-current={active ? "page" : undefined}
							aria-label={t("bots.sidebar.open", { name: bot.name })}
							data-telemetry-id="sidebar.bot_row"
							className="relative z-[1] flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg py-1.5 pl-2 pr-2.5 text-left outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring"
							onClick={() => void navigate({ to: "/bots/$botId", params: { botId: bot.id } })}
							type="button"
						>
							<BotMascot color={bot.color} baton={false} size="sm" />
							<span className="flex min-w-0 flex-1 flex-col">
								<span className="flex min-w-0 items-baseline gap-2">
									<span className="min-w-0 flex-1 truncate text-sm font-medium">{bot.name}</span>
									{time ? (
										<span className="shrink-0 font-sans text-micro tabular-nums text-passive">{time}</span>
									) : null}
								</span>
								{preview ? (
									<span className="truncate text-caption text-passive">{preview}</span>
								) : null}
							</span>
						</Pressable>
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent className="w-48">
					<ContextMenuItem className={actionMenuDestructiveItemClass} onSelect={() => setDeleting(true)}>
						<Trash2 aria-hidden="true" />
						{t("bots.delete.action")}
					</ContextMenuItem>
				</ContextMenuContent>
			</ContextMenu>
			<DeleteBotDialog bot={bot} open={deleting} onOpenChange={setDeleting} />
		</li>
	);
}
