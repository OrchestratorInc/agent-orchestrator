import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { InspectorTab } from "@aoagents/product-ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useHostConnection } from "../hooks/useHostConnection";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { cloudHostOrg, LOCAL_HOST } from "./hosts";

const OFFER_CHECK_MS = 60_000;
const OFFER_RETRY_MS = 5_000;

/**
 * Whether another machine offers side chats for this session: an older service
 * has no such route, and view only access may not read it. The last answer holds
 * while the machine is away.
 */
function useRemoteSideChatsOffered(session: WorkspaceSession | undefined, hostId: string | undefined): boolean {
	const { baseUrl } = useHostConnection(hostId);
	const { data } = useQuery({
		queryKey: ["remote-side-chats-offered", hostId, session?.id],
		enabled: Boolean(hostId && baseUrl && session?.mode === "chat" && !session.isTerminated),
		staleTime: OFFER_CHECK_MS,
		retry: false,
		refetchInterval: (query) => query.state.data === undefined || query.state.status === "error" ? OFFER_RETRY_MS : OFFER_CHECK_MS,
		queryFn: async () => {
			const response = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(session!.id)}/conversation/side-chats`);
			if (response.status >= 500 || response.status === 401 || response.status === 429) throw new AoError("SIDE_CHAT_CHECK_FAILED", `side chats check: ${response.status}`);
			return response.status !== 404 && response.status !== 403;
		},
	});
	return data === true;
}

/**
 * Side chats are for chat sessions on this computer, for those on another
 * machine whose service offers them, and for Cloud chat sessions whose control
 * plane offers them to this person. This keeps existing sides accessible;
 * creation and AO slash commands also require the live resume capability.
 */
export function useSideChatsAvailable(session: WorkspaceSession | undefined, hostId?: string): boolean {
	const remoteHost = hostId && hostId !== LOCAL_HOST ? hostId : undefined;
	const remoteOffered = useRemoteSideChatsOffered(session, session?.cloud || cloudHostOrg(remoteHost) ? undefined : remoteHost);
	// Keep existing side chats accessible while the parent controller hibernates.
	return Boolean(
		session &&
			(!remoteHost || remoteOffered) &&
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
 * and none being created, the tab is gone until it is asked for again.
 */
export function useSideChatTab(uiSessionId: string, available: boolean) {
	const view = useUiStore((state) => state.inspectorSessions[uiSessionId]?.view ?? "summary");
	const [tabs, setTabs] = useState<{ key: string; model: SideChatTabs }>();
	const onSideChatTabsChange = useCallback((model: SideChatTabs) => setTabs({ key: uiSessionId, model }), [uiSessionId]);
	const [reported, setReported] = useState<SideChatsState & { key: string }>();
	const current = reported?.key === uiSessionId ? reported : undefined;
	const onSideChatsChange = useCallback((next: SideChatsState) => setReported({ ...next, key: uiSessionId }), [uiSessionId]);
	const present = current?.present;
	const creating = current?.creating ?? false;
	const unavailable = current?.unavailable === true;
	const [emptySession, setEmptySession] = useState<string>();
	const none = unavailable || (present === false && !creating);
	useEffect(() => {
		const selected = useUiStore.getState().inspectorSessions[uiSessionId]?.view === "sideChat";
		setEmptySession(none && selected ? uiSessionId : undefined);
	}, [none, uiSessionId]);
	useEffect(() => {
		if (view !== "sideChat") setEmptySession(undefined);
	}, [view]);
	return {
		sideChatTabs: available && !unavailable && tabs?.key === uiSessionId ? tabs.model : undefined,
		onSideChatTabsChange,
		showTab: available && !unavailable && (present === true || (view === "sideChat" && emptySession !== uiSessionId)),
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
