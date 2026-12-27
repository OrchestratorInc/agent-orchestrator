import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";
import { useUiStore } from "../stores/ui-store";

/** Leaves the page of a session that only the saved sidebar still listed. */
export function SavedRowGone({ sessionId, message }: { sessionId: string; message: string }) {
	const navigate = useNavigate();
	const routedId = useRouterState({ select: (state) => (state.matches.at(-1)?.params as { sessionId?: string } | undefined)?.sessionId });
	const elsewhere = routedId !== undefined && routedId !== sessionId;
	useEffect(() => {
		if (elsewhere) return;
		useUiStore.getState().showGlobalToast(message);
		void navigate({ to: "/", replace: true });
	}, [elsewhere, message, navigate]);
	return null;
}
