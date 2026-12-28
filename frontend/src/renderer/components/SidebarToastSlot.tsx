import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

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
	useLayoutEffect(() => {
		register?.(rail ? "rail" : slot.current);
		return () => register?.(null);
	}, [rail, register]);
	return rail ? null : <div ref={slot} className="shrink-0 px-2 py-1 empty:hidden" />;
}

export function useSidebarToastTarget() {
	return useContext(SidebarToastTarget);
}
