import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { type Bot, useDeleteBot } from "../../hooks/useBots";
import { apiErrorMessage } from "../../lib/api-client";
import { ConfirmDialog } from "../ConfirmDialog";

/**
 * Confirms and deletes a bot: every session it runs stops, its folder and the
 * bot go, and its sessions stay in history. Bots are never archived. Shared by
 * the right panel and the sidebar row menu. Leaves the bot's chat if it is open.
 */
export function DeleteBotDialog({ bot, open, onOpenChange }: {
	bot: Pick<Bot, "id" | "name">;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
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
				remove.mutate(bot.id, {
					onSuccess: () => {
						onOpenChange(false);
						if (pathname === `/bots/${bot.id}`) void navigate({ to: "/" });
					},
				})
			}
		/>
	);
}
