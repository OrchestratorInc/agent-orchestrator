import { useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useLeaveBot } from "../../hooks/useBotReturnPlace";
import { type Bot, useDeleteBotInBackground } from "../../hooks/useBots";
import { apiErrorMessage } from "../../lib/api-client";
import { useUiStore } from "../../stores/ui-store";
import { ConfirmDialog } from "../ConfirmDialog";

/**
 * Confirms and deletes a bot: every session it runs stops, its folder and the
 * bot go, and its sessions stay in history. Bots are never archived. Shared by
 * the sidebar row's ⋮ and right-click menus. Deleting can take a while, so the
 * dialog closes at once: the bot's open page goes back to where the user was
 * before it, and the row shows Deleting… until the bot is gone. A failure
 * brings the row back with an error toast.
 */
export function DeleteBotDialog({ bot, open, onOpenChange }: {
	bot: Pick<Bot, "id" | "name">;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const leaveBot = useLeaveBot();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const deleteBot = useDeleteBotInBackground();
	return (
		<ConfirmDialog
			open={open}
			destructive
			initialFocus="cancel"
			title={t("bots.delete.title", { name: bot.name })}
			description={t("bots.delete.description")}
			confirmLabel={t("bots.delete.confirm")}
			onOpenChange={onOpenChange}
			onConfirm={() => {
				onOpenChange(false);
				if (pathname === `/bots/${bot.id}`) void leaveBot();
				deleteBot(bot.id, (error) =>
					useUiStore.getState().showGlobalToast(apiErrorMessage(error, t("bots.delete.failedNamed", { name: bot.name })), undefined, { tone: "error" }),
				);
			}}
		/>
	);
}
