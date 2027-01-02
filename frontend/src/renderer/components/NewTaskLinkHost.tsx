import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NewTaskLink } from "../../shared/deep-links";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { aoBridge } from "../lib/bridge";
import { fillNewTaskFromLink, newTaskDraftState } from "../lib/new-task-link";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSummary } from "../types/workspace";
import { ConfirmDialog } from "./ConfirmDialog";

type Offer = { link: NewTaskLink; replacesDraft: boolean; closesSettings: boolean };

/**
 * Fills in New task from an ao-app://new-task link. Any web page can open one,
 * so it never sends, and asks before it replaces a draft or closes Settings.
 */
export function NewTaskLinkHost() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [offer, setOffer] = useState<Offer | null>(null);

	const open = useCallback((link: NewTaskLink) => {
		if (newTaskDraftState() === "sending") {
			showGlobalToast(t("newTask.linkWhileSending"));
			return;
		}
		if (!fillNewTaskFromLink(link, queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey))) {
			showGlobalToast(t("chat.draft.saveFailed"), undefined, "error");
		}
	}, [queryClient, showGlobalToast, t]);

	// While one link is offered the next stays in the main process, so the text being read never changes.
	useEffect(() => {
		if (offer) return;
		const take = async () => {
			const link = await aoBridge.app.takePendingNewTaskLink();
			if (!link) return;
			const draft = newTaskDraftState();
			const replacesDraft = draft === "in-use";
			const closesSettings = useUiStore.getState().settingsModal !== null;
			if (draft !== "sending" && (replacesDraft || closesSettings)) setOffer({ link, replacesDraft, closesSettings });
			else open(link);
		};
		const stop = aoBridge.app.onNewTaskLink(() => void take());
		void take();
		return stop;
	}, [offer, open]);

	return (
		<ConfirmDialog
			open={offer !== null}
			title={t("newTask.linkTitle")}
			description={[
				t("newTask.linkDescription"),
				offer?.replacesDraft ? t("newTask.linkReplacesDraft") : "",
				offer?.closesSettings ? t("newTask.linkClosesSettings") : "",
			].filter(Boolean).join(" ")}
			confirmLabel={t(offer?.replacesDraft ? "newTask.linkReplace" : "newTask.linkOpen")}
			initialFocus="cancel"
			onConfirm={() => {
				if (offer) open(offer.link);
				setOffer(null);
			}}
			onOpenChange={(next) => {
				if (!next) setOffer(null);
			}}
		>
			{offer ? <p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-control text-foreground wrap-anywhere">{offer.link.prompt}</p> : null}
		</ConfirmDialog>
	);
}
