import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useUiStore } from "../stores/ui-store";

/** Leaves the page of a session that only the saved sidebar still listed. */
export function SavedRowGone({ message }: { message: string }) {
	const navigate = useNavigate();
	useEffect(() => {
		useUiStore.getState().showGlobalToast(message);
		void navigate({ to: "/", replace: true });
	}, [message, navigate]);
	return null;
}
