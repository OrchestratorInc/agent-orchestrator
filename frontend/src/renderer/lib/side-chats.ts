import type { InspectorTab } from "@aoagents/product-ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";

/**
 * Side chats are for this computer's chat sessions whose harness the daemon
 * supports, and for Cloud chat sessions whose control plane offers them to
 * this person. This keeps existing sides accessible; creation and AO slash
 * commands also require the live resume capability.
 */
export function useSideChatsAvailable(session: WorkspaceSession | undefined, hostId?: string): boolean {
	// Keep existing side chats accessible while the parent controller hibernates.
	return Boolean(
		session &&
			!hostId &&
			session.mode === "chat" &&
			(!session.cloud || session.cloud.sideChats?.available === true) &&
			!session.isTerminated,
	);
}

/**
 * What the chat surface knows about a session's side chats. `present` is
 * undefined until their list has loaded. `unavailable` means the surface will
 * not host side chats right now, such as for a Cloud viewer who cannot compose.
 */
export type SideChatsState = { present: boolean | undefined; creating: boolean; unavailable?: boolean };

/**
 * The inspector's Side chat tab shows only while the session has a side chat,
 * or while it is selected so a new side chat can open in it. With none left
 * and none being created, a selected Side chat tab falls back to Summary.
 */
export function useSideChatTab(uiSessionId: string, available: boolean) {
	const view = useUiStore((state) => state.inspectorSessions[uiSessionId]?.view ?? "summary");
	const setInspectorView = useUiStore((state) => state.setInspectorView);
	const [tabs, setTabs] = useState<{ key: string; model: SideChatTabs }>();
	const onSideChatTabsChange = useCallback((model: SideChatTabs) => setTabs({ key: uiSessionId, model }), [uiSessionId]);
	const [reported, setReported] = useState<SideChatsState & { key: string }>();
	const current = reported?.key === uiSessionId ? reported : undefined;
	const onSideChatsChange = useCallback((next: SideChatsState) => setReported({ ...next, key: uiSessionId }), [uiSessionId]);
	const present = current?.present;
	const creating = current?.creating ?? false;
	const unavailable = current?.unavailable === true;
	const populatedSession = useRef<string | undefined>(undefined);
	useEffect(() => {
		const hadSides = populatedSession.current === uiSessionId;
		populatedSession.current = present && !unavailable ? uiSessionId : undefined;
		if (!unavailable && (present !== false || creating)) return;
		const ui = useUiStore.getState();
		const inspector = ui.inspectorSessions[uiSessionId];
		if (inspector?.view !== "sideChat") return;
		if (hadSides && !unavailable && inspector.openTabs?.every(id => id === "sideChat" || id.startsWith("sideChat:"))) {
			ui.setInspectorOpen(uiSessionId, false);
		}
		setInspectorView(uiSessionId, "summary");
	}, [creating, present, unavailable, setInspectorView, uiSessionId]);
	return {
		sideChatTabs: available && !unavailable && tabs?.key === uiSessionId ? tabs.model : undefined,
		onSideChatTabsChange,
		showTab: available && !unavailable && (present === true || view === "sideChat"),
		onSideChatsChange,
	};
}

export type SideChatTabs = {
	activeId?: string;
	create?: () => void;
	items: {
		id: string;
		label: string;
		select: () => void;
		close?: () => void;
		render: NonNullable<InspectorTab["renderTab"]>;
	}[];
};
