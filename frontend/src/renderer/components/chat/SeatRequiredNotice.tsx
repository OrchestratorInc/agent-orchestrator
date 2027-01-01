import { BadgeCheck } from "@/components/app-icons";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { openCloudUpgrade } from "../../lib/cloud-upgrade";
import { Button } from "../ui/button";

/**
 * Above the chat box of a session shared with this person to edit, while the
 * workspace that owns it needs them to have a seat (or a plan of their own)
 * first: they can watch, and either ask the workspace for a seat or get a
 * plan of their own. Their own plan is offered only where they can buy one.
 */
export function SeatRequiredNotice({ orgId }: { orgId: string }) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const offering = useCloudOffering();
	const [state, setState] = useState<"idle" | "asking" | "asked" | "failed">("idle");
	const canBuyOwn = offering.selfServeBilling && offering.canManageBilling && offering.org?.id !== orgId;
	const ask = async () => {
		setState("asking");
		try {
			await client.requestBillingSeat(orgId);
			setState("asked");
		} catch (cause) {
			// Already covered meanwhile (a seat, or a plan): the live state catches up on its own.
			setState(cause instanceof CloudCpError && cause.code === "SEAT_NOT_NEEDED" ? "asked" : "failed");
		}
	};
	return (
		<div
			role="status"
			data-composer-notice
			data-seat-required-notice=""
			className="flex min-w-0 items-start gap-2 rounded-t-(--radius-chat-composer) border-b border-border bg-surface px-3 py-2 text-xs"
		>
			<BadgeCheck aria-hidden="true" className="mt-px size-icon-sm shrink-0 text-muted-foreground" />
			<div className="flex min-w-0 flex-1 flex-col gap-1">
				<p className="text-foreground">{t("chat.seat.title")}</p>
				<p className="text-muted-foreground">
					{state === "asked" ? t("chat.seat.asked") : canBuyOwn ? t("chat.seat.body") : t("chat.seat.bodyAskOnly")}
				</p>
				{state === "failed" ? <p role="alert" className="text-destructive">{t("chat.seat.askFailed")}</p> : null}
				{state !== "asked" || canBuyOwn ? (
					<div className="flex flex-wrap items-center gap-1">
						{state !== "asked" ? (
							<Button type="button" size="xs" variant="secondary" disabled={state === "asking"} onClick={() => void ask()}>
								{t("chat.seat.ask")}
							</Button>
						) : null}
						{canBuyOwn ? (
							<Button type="button" size="xs" variant="ghost" onClick={() => openCloudUpgrade("seat_required")}>
								{t("chat.seat.ownPlan")}
							</Button>
						) : null}
					</div>
				) : null}
			</div>
		</div>
	);
}
