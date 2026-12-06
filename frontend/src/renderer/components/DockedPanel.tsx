import { useCallback, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { setDockPanelHost } from "../lib/dock-panels";
import { TabCloseButton, TerminalTabFrame } from "./TerminalTabFrame";

/** The center strip's tab for a sidebar panel docked beside the chat. */
export function DockedPanelChip({ active, icon, label, onActivate, onClose }: {
	active: boolean;
	icon: ReactNode;
	label: string;
	onActivate: () => void;
	onClose: () => void;
}) {
	const { t } = useTranslation();
	return (
		<TerminalTabFrame
			action={<TabCloseButton label={t("files.closeTab", { name: label })} onClose={onClose} />}
			active={active}
			buttonProps={{
				"aria-label": label,
				"aria-selected": active,
				onClick: onActivate,
				role: "tab",
				tabIndex: active ? 0 : -1,
				title: label,
				type: "button",
			}}
			icon={<span className="inline-flex shrink-0 [&_svg]:size-icon-base">{icon}</span>}
			label={label}
			onClose={onClose}
		/>
	);
}

/** Where the session inspector draws a docked panel: the center pane only offers the room. */
export function DockedPanelHost({ sessionKey, view }: { sessionKey: string; view: string }) {
	const ref = useCallback((element: HTMLDivElement | null) => setDockPanelHost(sessionKey, view, element), [sessionKey, view]);
	return <div className="flex h-full min-h-0 flex-col bg-background" data-docked-panel={view} ref={ref} />;
}
