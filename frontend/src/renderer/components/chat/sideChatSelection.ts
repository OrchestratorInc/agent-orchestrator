import { createElement, useCallback, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useLatestCallback } from "../../hooks/useStable";
import { apiErrorCode } from "../../lib/api-client";
import type { ChatDraftExcerptReference } from "../../lib/chat-drafts";
import type { SideChatTabs, SideChatsState } from "../../lib/side-chats";
import { useUiStore } from "../../stores/ui-store";
import { HideLiveStartup } from "./ChatTimelineItems";
import type { useIndependentSideChats } from "./IndependentSideChats";

export function useSideChatSurface(
	uiSessionId: string,
	conversationId: string | undefined,
	sideChats: ReturnType<typeof useIndependentSideChats>,
	{ container, onTabsChange, onStateChange, unavailable = false }: {
		container?: HTMLDivElement | null;
		onTabsChange?: (tabs: SideChatTabs) => void;
		onStateChange?: (state: SideChatsState) => void;
		unavailable?: boolean;
	},
) {
	const openSideInspector = useCallback(() => {
		const ui = useUiStore.getState();
		ui.setInspectorView(uiSessionId, "sideChat");
		ui.setInspectorOpen(uiSessionId, true);
	}, [uiSessionId]);
	const show = useLatestCallback(sideChats.show);
	useEffect(() => { if (container) show(); }, [container, show]);
	const present = sideChats.loaded ? sideChats.sides.length > 0 : undefined;
	const creating = sideChats.pending;
	const reported = useRef<SideChatsState | undefined>(undefined);
	useEffect(() => {
		if (unavailable) reported.current = { present: false, creating: false, unavailable: true };
		else if (present !== undefined || reported.current?.unavailable) reported.current = { present, creating };
		else return;
		onStateChange?.(reported.current);
	}, [onStateChange, creating, present, unavailable]);
	// A pending action owns its destination; an unanswered creation owns only its
	// request identity. Reselecting text must not turn a lost reply into a new fork.
	const selectionSideScope = useMemo(() => ({ active: true,
		processing: new Map<string, Promise<void>>(),
		receipts: new Map<string, { creationKey: string; excerpt: ChatDraftExcerptReference }>(),
	}), [uiSessionId, conversationId]);
	const selectionSideScopeRef = useRef(selectionSideScope);
	selectionSideScopeRef.current = selectionSideScope;
	const selectionSideChatsRef = useRef(sideChats);
	selectionSideChatsRef.current = sideChats;
	useEffect(() => {
		selectionSideScope.active = true;
		return () => {
			selectionSideScope.active = false;
			selectionSideScope.processing.clear(); selectionSideScope.receipts.clear();
		};
	}, [selectionSideScope]);
	const attachToSide = async (excerpt: ChatDraftExcerptReference) => {
		const current = () => selectionSideScope.active && selectionSideScopeRef.current === selectionSideScope;
		if (!current()) throw new Error("Side chat is no longer active.");
		const identity = JSON.stringify([uiSessionId, excerpt.conversationId, excerpt.messageId, excerpt.revision, excerpt.text, excerpt.snapshot?.sourceRange, excerpt.snapshot?.renderedRange]);
		const pending = selectionSideScope.processing.get(identity);
		if (pending) return pending;
		const destination = selectionSideChatsRef.current;
		const destinationId = destination.activeId;
		// Reserve before any UI update or synchronous failure can trigger activation.
		const action = Promise.resolve().then(async () => {
			if (!current()) throw new Error("Side chat is no longer active.");
			openSideInspector();
			if (destinationId) {
				if (!selectionSideChatsRef.current.sides.some(side => side.id === destinationId)) throw new Error("Side chat is no longer active.");
				await destination.addReference(destinationId, excerpt);
				destination.show(destinationId);
			} else {
				let receipt = selectionSideScope.receipts.get(identity);
				if (!receipt) {
					receipt = { creationKey: crypto.randomUUID(), excerpt: { ...excerpt } };
					selectionSideScope.receipts.set(identity, receipt);
				}
				try {
					await destination.create(receipt.excerpt, false, receipt.creationKey, {
						isCurrent: current,
						shouldActivate: () => current() && selectionSideChatsRef.current.activeId === destinationId,
					});
				} catch (error) {
					// A confirmed close is terminal, not an unanswered creation. Do not retry
					// automatically; the next deliberate Add may allocate a fresh request.
					if (apiErrorCode(error) === "CHAT_SIDE_CLOSED") selectionSideScope.receipts.delete(identity);
					throw error;
				}
				if (!current()) throw new Error("Side chat is no longer active.");
				selectionSideScope.receipts.delete(identity);
			}
		});
		selectionSideScope.processing.set(identity, action);
		try {
			await action;
		} finally {
			selectionSideScope.processing.delete(identity);
		}
	};
	return {
		attachToSide,
		working: sideChats.sides.some((side) => side.hasWork),
		openSideInspector,
		panel: container && !unavailable ? createPortal(createElement(HideLiveStartup.Provider, { value: false }, sideChats.panel), container) : onTabsChange ? sideChats.closeDialog : null,
	};
}
