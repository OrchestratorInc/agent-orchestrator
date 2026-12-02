import { useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useLeaveBot } from "../../hooks/useBotReturnPlace";
import { type Bot, useDeleteBot } from "../../hooks/useBots";
import { apiErrorMessage } from "../../lib/api-client";
import { ConfirmDialog } from "../ConfirmDialog";

/**
 * Confirms and deletes a bot: every session it runs stops, its folder and the
 * bot go, and its sessions stay in history. Bots are never archived. Shared by
 * the sidebar row's ⋮ and right-click menus. When the bot's chat is open it
 * goes back to where the user was before it first, since this dialog leaves
 * with the bot's row once the bot is gone.
 */
export function DeleteBotDialog({ bot, open, onOpenChange }: {
	bot: Pick<Bot, "id" | "name">;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const leaveBot = useLeaveBot();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const remove = useDeleteBot();
	return (
		<ConfirmDialog
			open={open}
			destructive
			initialFocus="cancel"
			title={t("bots.delete.title", { name: bot.name })}
			description={t("bots.delete.description")}
			confirmLabel={t("bots.delete.confirm")}
			busy={remove.isPending}
			busyLabel={t("bots.delete.busy")}
			error={remove.error ? apiErrorMessage(remove.error, t("bots.delete.failed")) : null}
			onOpenChange={(next) => {
				if (!next) remove.reset();
				onOpenChange(next);
			}}
			onConfirm={() =>
				void (async () => {
					if (pathname === `/bots/${bot.id}`) await leaveBot();
					remove.mutate(bot.id, { onSuccess: () => onOpenChange(false) });
				})()
			}
		/>
	);
}
