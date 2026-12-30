import { useTranslation } from "react-i18next";
import { WifiOff } from "@/components/app-icons";
import type { SidebarSourceNotice } from "../hooks/useSidebarLists";
import { describeCloudError } from "../lib/cloud-error-copy";
import { SidebarMenuSkeleton } from "./ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const SKELETON_ROWS = ["a", "b", "c", "d", "e", "f", "g", "h"];

/** The sidebar's lists before anything is known of them. */
export function SidebarListsSkeleton() {
	const { t } = useTranslation();
	return (
		<div aria-busy="true" aria-label={t("common.loading")} className="sidebar-expanded-chrome flex flex-col gap-0.5" data-sidebar-loading="" role="status">
			{SKELETON_ROWS.map((row) => <SidebarMenuSkeleton key={row} showIcon />)}
		</div>
	);
}

/** Names each source whose rows are not up to date, under the lists so that it moves none of them. */
export function SidebarSourceNotices({ notices }: { notices: readonly SidebarSourceNotice[] }) {
	const { t } = useTranslation();
	if (notices.length === 0) return null;
	return (
		<div className="sidebar-expanded-chrome flex shrink-0 flex-col px-2 pt-1" data-sidebar-source-notices="">
			{notices.map(({ hostId, label, error, state }) => {
				const failed = state === "failed";
				const status = (
					<span className="flex h-7 min-w-0 items-center gap-1.5 px-1.5 text-label text-passive" role="status" tabIndex={failed && !hostId ? 0 : undefined}>
						<span className="truncate">{hostId ? label || hostId : t("shell.cloudProjectBadge")}</span>
						{failed ? <WifiOff aria-hidden="true" className="size-icon-xs shrink-0 text-warning" /> : null}
						<span className={failed ? "shrink-0 text-warning" : "shrink-0 text-muted-foreground"}>{failed ? t("remote.offline") : t("remote.reconnectingUnnamed")}</span>
					</span>
				);
				return failed && !hostId ? (
					<Tooltip key="cloud">
						<TooltipTrigger asChild>{status}</TooltipTrigger>
						<TooltipContent className="max-w-72">{describeCloudError(error, t, t("cloudError.unreachable")).summary}</TooltipContent>
					</Tooltip>
				) : <div key={hostId ?? "cloud"}>{status}</div>;
			})}
		</div>
	);
}
