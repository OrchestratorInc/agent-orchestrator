import { Plus } from "@/components/app-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { isMacPlatform } from "../lib/platform";
import type { WorkspaceSession } from "../types/workspace";
import { prefetchSessionsMenu, SessionsSubmenu } from "./SessionsSubmenu";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuShortcut, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger, useShortcutKeys } from "./ui/tooltip";

export function CenterNewTabMenu({ sessionId, terminalError, onNewTerminal, onOpenSession }: {
	sessionId: string;
	terminalError?: string;
	onNewTerminal: () => void;
	onOpenSession: (session: WorkspaceSession) => void;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const prefetch = () => prefetchSessionsMenu(queryClient);
	const terminalKeys = useShortcutKeys("new-shell-terminal");
	return (
		<DropdownMenu>
			<Tooltip>
				<DropdownMenuTrigger asChild onFocus={prefetch} onPointerDown={prefetch} onPointerEnter={prefetch}>
					<TooltipTrigger asChild>
						<Button
							aria-label={t("browser.newTab")}
							data-telemetry-id="tab.new"
							data-terminal-focus-handoff="true"
							size="icon-sm"
							type="button"
							variant="quiet"
						>
							<Plus aria-hidden="true" className="size-icon-sm" />
						</Button>
					</TooltipTrigger>
				</DropdownMenuTrigger>
				<TooltipContent side="bottom">{terminalError ?? t("browser.newTab")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="start" className="min-w-52" data-browser-native-overlay="true" data-testid="center-tab-menu">
				<DropdownMenuItem data-testid="center-tab-menu-terminal" onSelect={onNewTerminal}>
					<span className="truncate">{t("terminal.new")}</span>
					{terminalKeys && !terminalError ? <DropdownMenuShortcut aria-hidden="true">{terminalKeys.join(isMacPlatform() ? "" : "+")}</DropdownMenuShortcut> : null}
				</DropdownMenuItem>
				<SessionsSubmenu exclude={[sessionId]} onOpen={onOpenSession} testId="center-sessions-menu" />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
