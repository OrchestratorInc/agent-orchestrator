import { useTranslation } from "react-i18next";
import { SidebarMenuSkeleton } from "./ui/sidebar";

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
