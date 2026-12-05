import { useNavigate, useRouterState } from "@tanstack/react-router";
import { MoreVertical, Plus, Trash2 } from "@/components/app-icons";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStartBotCreation } from "../../hooks/useBotCreation";
import { type Bot, useBotLastMessage, useBots } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { formatBotRowTime } from "../../lib/bots";
import { cn } from "../../lib/utils";
import { useBotPendingStore } from "../../stores/bot-pending-store";
import { NavRowHighlight } from "../NavRowHighlight";
import { Button } from "../ui/button";
import { dropdownMenuKit, MenuEntries, MenuKitContext, type MenuEntry } from "../menu-model";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "../ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu";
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
	const { start } = useStartBotCreation();
	const creating = useBotPendingStore((state) => state.creating);
	const activeBotId = useRouterState({
		select: (state) => /^\/bots\/([^/]+)$/.exec(state.location.pathname)?.[1],
	});
	const list = bots.data ?? [];

	return (
		<div
			// min-w-0: the sidebar lays its sections out in a grid, and a long last
			// message would otherwise widen the whole column past the sidebar.
			className="sidebar-expanded-chrome mb-2 flex min-h-0 min-w-0 shrink-0 flex-col group-data-[collapsible=icon]:hidden"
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
			{open && (list.length > 0 || creating.length > 0) ? (
				<ul className="flex flex-col gap-0.5 py-0.5" data-testid="sidebar-bots-list">
					{list.map((bot) => (
						<BotRow key={bot.id} bot={bot} active={bot.id === activeBotId} />
					))}
					{creating.map((bot) => (
						<PendingBotRow key={bot.key} name={bot.name} color={bot.color} status={t("bots.sidebar.creating")} />
					))}
				</ul>
			) : null}
		</div>
	);
}

/** A bot on its way in or out: its look and name with what is happening, not clickable. */
function PendingBotRow({ name, color, status }: { name: string; color: string; status: string }) {
	return (
		<li aria-busy="true" aria-label={`${name}: ${status}`} className="flex min-h-11 items-center gap-2 rounded-lg py-1.5 pl-2 pr-2.5 text-muted-foreground opacity-60" data-bot-row-pending="">
			<BotMascot color={color} baton={false} size="sm" />
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate text-sm font-medium">{name}</span>
				<span className="truncate text-caption text-passive">{status}</span>
			</span>
		</li>
	);
}

function BotRow({ bot, active }: { bot: Bot; active: boolean }) {
	const { t } = useTranslation();
	const deleting = useBotPendingStore((state) => Boolean(state.deleting[bot.id]));
	if (deleting) return <PendingBotRow name={bot.name} color={bot.color} status={t("bots.delete.busy")} />;
	return <LiveBotRow bot={bot} active={active} />;
}

function LiveBotRow({ bot, active }: { bot: Bot; active: boolean }) {
	const { t, i18n } = useTranslation();
	const navigate = useNavigate();
	const [confirming, setConfirming] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const last = useBotLastMessage(bot.homeSessionId).data;
	const time = last ? formatBotRowTime(last.at, new Date(), i18n.language) : "";
	const preview = last ? (last.fromUser ? t("bots.sidebar.fromYou", { text: last.text }) : last.text) : "";
	// The ⋮ button and right-click show these same rows, as a project row's do.
	const menuEntries: MenuEntry[] = [
		{
			kind: "item",
			id: "delete",
			icon: <Trash2 aria-hidden="true" />,
			label: t("bots.delete.action"),
			destructive: true,
			onSelect: () => setConfirming(true),
		},
	];

	return (
		<li>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div
						className={cn(
							"group/bot-row group/nav-row relative flex w-full items-center rounded-lg text-muted-foreground hover:text-foreground",
							active && "text-foreground",
						)}
						data-bot-row=""
					>
						<NavRowHighlight active={active} />
						<Pressable
							aria-current={active ? "page" : undefined}
							aria-label={t("bots.sidebar.open", { name: bot.name })}
							data-telemetry-id="sidebar.bot_row"
							className="relative z-[1] flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg py-1.5 pl-2 pr-2.5 text-left outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring group-hover/bot-row:pr-9 group-focus-within/bot-row:pr-9"
							onClick={() => void navigate({ to: "/bots/$botId", params: { botId: bot.id } })}
							type="button"
						>
							<BotMascot color={bot.color} baton={false} size="sm" />
							<span className="flex min-w-0 flex-1 flex-col">
								<span className="flex min-w-0 items-baseline gap-2">
									<span className="min-w-0 flex-1 truncate text-sm font-medium">{bot.name}</span>
									{time ? (
										<span
											className={cn(
												"shrink-0 font-sans text-micro tabular-nums text-passive group-hover/bot-row:opacity-0 group-focus-within/bot-row:opacity-0",
												menuOpen && "opacity-0",
											)}
										>
											{time}
										</span>
									) : null}
								</span>
								{preview ? (
									<span className="truncate text-caption text-passive">{preview}</span>
								) : null}
							</span>
						</Pressable>
						{/* The row's actions, outside its navigation surface: shown on hover or
						    focus (and while open) without moving the label. */}
						<div
							className={cn(
								"absolute inset-y-0 right-1 z-[1] flex items-center opacity-0 group-hover/bot-row:opacity-100 group-focus-within/bot-row:opacity-100",
								menuOpen && "opacity-100",
							)}
							data-bot-actions=""
						>
							<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
								<DropdownMenuTrigger asChild>
									<Button
										size="icon-xs"
										variant="quiet"
										data-telemetry-id="sidebar.bot_menu"
										aria-label={t("bots.sidebar.actions", { name: bot.name })}
										className="sidebar-icon-action [&_svg]:size-icon-md"
										type="button"
									>
										<MoreVertical aria-hidden="true" />
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent side="right" align="start" className="min-w-44">
									<MenuKitContext.Provider value={dropdownMenuKit}>
										<MenuEntries entries={menuEntries} />
									</MenuKitContext.Provider>
								</DropdownMenuContent>
							</DropdownMenu>
						</div>
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent className="w-48">
					<MenuEntries entries={menuEntries} />
				</ContextMenuContent>
			</ContextMenu>
			<DeleteBotDialog bot={bot} open={confirming} onOpenChange={setConfirming} />
		</li>
	);
}
