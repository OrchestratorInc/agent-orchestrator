import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";
import { isWebApp } from "../lib/web-app";
import { useUiStore } from "../stores/ui-store";
import { useIsMobile } from "./use-mobile";

/** On a phone-sized web page the sidebar is a drawer over the page: it starts shut, and following a link shuts it. */
export function useDrawerSidebar(): void {
	const isDrawer = useIsMobile() && isWebApp;
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	useEffect(() => {
		if (isDrawer) useUiStore.setState({ isSidebarOpen: false });
	}, [isDrawer, pathname]);
}
