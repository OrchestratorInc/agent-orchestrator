import { useTranslation } from "react-i18next";
import { useRef } from "react";
import { SwipeNavigation } from "./SwipeNavigation";
import { SettingsPane, SettingsProvider, useSettingsPage } from "./SettingsDialog";
import { SettingsSidebarNav } from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";
import { TooltipProvider } from "./ui/tooltip";
import { Pressable } from "./ui/pressable";

function Nav({ onHome }: { onHome?: () => void }) {
	const { t } = useTranslation();
	const layer = useSettingsPage();
	if (!layer) return null;
	return (
		<>
			<SettingsSidebarNav layer={layer} />
			{/* Mirrors the sidebar footer's Back row. */}
			{onHome && <Pressable onClick={() => layer.closeForHome(onHome)}>{t("shell.goHome")}</Pressable>}
			<Pressable onClick={layer.close}>{t("settings.back")}</Pressable>
		</>
	);
}

function CenterPane() {
	const layer = useSettingsPage();
	const ref = useRef<HTMLDivElement>(null);
	return <div ref={ref}><SettingsPane />{layer && <SwipeNavigation containerRef={ref} navigation={layer.navigation} />}</div>;
}

/** Test-only stand-in for the shell: settings sidebar section beside the settings pane. */
export function SettingsDialog({ routedProjectIsCloud, onHome }: { routedProjectIsCloud?: boolean; onHome?: () => void } = {}) {
	return (
		<SettingsProvider routedProjectIsCloud={routedProjectIsCloud}>
			<TooltipProvider>
				<SidebarProvider>
					<Nav onHome={onHome} />
					<CenterPane />
				</SidebarProvider>
			</TooltipProvider>
		</SettingsProvider>
	);
}
