import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Plug, Settings2 } from "@/components/app-icons";
import { cn } from "@/lib/utils";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useUiStore } from "../../stores/ui-store";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { CHAT_MENU_CLASS, TRIGGER_CLASS } from "./TurnSettingsBar";

export const cloudSessionConnectorsQueryKey = (baseUrl: string, userId: string, orgId: string, sessionId: string) =>
	["cloud-connectors", "session", baseUrl, userId, orgId, sessionId] as const;

export function CloudChatConnectorsMenu({ orgId, sessionId, owned }: { orgId: string; sessionId: string; owned: boolean }) {
	const { t } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const query = useQuery({
		queryKey: cloudSessionConnectorsQueryKey(baseUrl, userId, orgId, sessionId),
		enabled: ready,
		staleTime: 60_000,
		retry: false,
		queryFn: ({ signal }) => client.getSessionConnectors(orgId, sessionId, { signal }),
	});
	const connectors = query.data?.connectors ?? [];
	if (connectors.length === 0) return null;
	const attention = connectors.some((connector) => !connector.available);
	const label = t("chat.connectors.chip", { count: connectors.length });
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button type="button" variant="ghost" size="sm" className={cn(TRIGGER_CLASS, "px-2")} aria-label={label} title={label} data-chat-connectors>
					<Plug className={cn("size-icon-sm", attention && "text-warning")} aria-hidden="true" />
					<span className="tabular-nums">{connectors.length}</span>
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className={cn(CHAT_MENU_CLASS, "min-w-64 max-w-80")}>
				<DropdownMenuLabel>{t("chat.connectors.cloudOwner")}</DropdownMenuLabel>
				<div role="list" aria-label={label} className="flex max-h-80 flex-col overflow-y-auto">
					{connectors.map((connector) => (
						<div key={connector.key} role="listitem" className="flex items-start justify-between gap-3 px-2 py-1.5">
							<span className="min-w-0">
								<span className="block truncate text-foreground">{connector.name}</span>
								{connector.available ? null : (
									<span className="block text-muted-foreground">{t(`settings.connectors.cloud.unavailable.${connector.unavailableReason ?? "local_command"}`)}</span>
								)}
							</span>
							<span className={cn("shrink-0", connector.available ? "text-muted-foreground" : "text-warning")}>
								{t(connector.available ? "chat.connectors.cloudInUse" : "chat.connectors.cloudUnavailable")}
							</span>
						</div>
					))}
				</div>
				{owned ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem onSelect={() => useUiStore.getState().openGlobalSettings("connectors", { preserveProject: true })}>
							<Settings2 aria-hidden="true" />
							{t("chat.connectors.manage")}
						</DropdownMenuItem>
					</>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
