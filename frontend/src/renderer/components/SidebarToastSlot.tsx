import { createContext, useContext, useState, type ReactNode } from "react";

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
	return <div ref={register} className="shrink-0 px-2 py-1 empty:hidden" />;
}

export function useSidebarToastTarget() {
	return useContext(SidebarToastTarget);
}
