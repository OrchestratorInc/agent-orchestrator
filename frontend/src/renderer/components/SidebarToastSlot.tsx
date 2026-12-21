import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { dismissNotificationToasts, isNotificationToastKey } from "../lib/notification-toast";
import { useUiStore } from "../stores/ui-store";

const SidebarToastTarget = createContext<HTMLElement | null>(null);
const RegisterSidebarToastTarget = createContext<((node: HTMLDivElement | null) => void) | undefined>(undefined);

export function SidebarToastProvider({ children }: { children: ReactNode }) {
	const [target, setTarget] = useState<HTMLDivElement | null>(null);
	return (
		<RegisterSidebarToastTarget.Provider value={setTarget}>
			<SidebarToastTarget.Provider value={target}>{children}</SidebarToastTarget.Provider>
		</RegisterSidebarToastTarget.Provider>
	);
}

export function SidebarToastSlot() {
	const register = useContext(RegisterSidebarToastTarget);
	const hasNotification = useUiStore((state) => state.globalToasts.some((toast) => isNotificationToastKey(toast.dedupeKey)));
	useLayoutEffect(() => {
		if (hasNotification) dismissNotificationToasts();
	}, [hasNotification]);
	return <div ref={register} className="shrink-0 px-2 py-1 empty:hidden" />;
}

export function useSidebarToastTarget() {
	return useContext(SidebarToastTarget);
}
