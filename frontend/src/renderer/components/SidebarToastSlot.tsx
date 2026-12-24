import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { dismissNotificationToasts, isNotificationToastKey } from "../lib/notification-toast";
import { useUiStore } from "../stores/ui-store";

type ToastTarget = HTMLDivElement | "rail" | null;
const SidebarToastTarget = createContext<ToastTarget>(null);
const RegisterSidebarToastTarget = createContext<((node: ToastTarget) => void) | undefined>(undefined);

export function SidebarToastProvider({ children }: { children: ReactNode }) {
	const [target, setTarget] = useState<ToastTarget>(null);
	return (
		<RegisterSidebarToastTarget.Provider value={setTarget}>
			<SidebarToastTarget.Provider value={target}>{children}</SidebarToastTarget.Provider>
		</RegisterSidebarToastTarget.Provider>
	);
}

export function SidebarToastSlot({ rail = false }: { rail?: boolean }) {
	const slot = useRef<HTMLDivElement>(null);
	const register = useContext(RegisterSidebarToastTarget);
	const hasNotification = useUiStore((state) => state.globalToasts.some((toast) => isNotificationToastKey(toast.dedupeKey)));
	useLayoutEffect(() => {
		register?.(rail ? "rail" : slot.current);
		return () => register?.(null);
	}, [rail, register]);
	useLayoutEffect(() => {
		if (!rail && hasNotification) dismissNotificationToasts();
	}, [hasNotification, rail]);
	return rail ? null : <div ref={slot} className="shrink-0 px-2 py-1 empty:hidden" />;
}

export function useSidebarToastTarget() {
	return useContext(SidebarToastTarget);
}
