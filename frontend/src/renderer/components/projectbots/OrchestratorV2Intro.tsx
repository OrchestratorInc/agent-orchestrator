import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { useRestoreFocusOnClose } from "../../hooks/useRestoreFocusOnClose";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "../ui/dialog";
import { BotCast } from "./BotCast";

/**
 * Asks before Orchestrator V2 turns on: the bots, an example of what they do,
 * and what else switches with this app. Only Turn on V2 turns it on; any other
 * way of closing it does what Not now does.
 */
export function OrchestratorV2Intro({ open, saving, failed, onTurnOn, onNotNow, onDismiss }: {
	open: boolean;
	saving: boolean;
	failed: boolean;
	onTurnOn: () => void;
	onNotNow: () => void;
	onDismiss: () => void;
}) {
	const { t } = useTranslation();
	const content = useRef<HTMLDivElement>(null);
	// It opens from code, with no trigger for Radix to return focus to.
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next && !saving) onDismiss(); }}>
			<DialogContent
				ref={content}
				className={settingsDialogContentClass}
				data-dialog-layout="confirm"
				data-dialog-size="wide"
				showCloseButton={false}
				// The offer can open while someone types: with no button focused, Enter or Space answers nothing.
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					content.current?.focus();
				}}
				onCloseAutoFocus={restoreFocusOnClose}
			>
				<BotCast />
				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0")}>
					<DialogTitle>{t("projectBots.intro.title")}</DialogTitle>
					<DialogDescription className="text-muted-foreground">{t("projectBots.intro.description")}</DialogDescription>
					<p className="text-control text-muted-foreground">{t("projectBots.intro.alsoSwitches")}</p>
					{failed ? <p className="text-xs text-error" role="alert">{t("settings.orchestratorModeSaveFailed")}</p> : null}
				</div>
				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "border-t-0")}>
					<Button type="button" variant="secondary" disabled={saving} onClick={onNotNow}>
						{t("projectBots.intro.notNow")}
					</Button>
					<Button type="button" variant="primary" disabled={saving} onClick={onTurnOn}>
						{t("projectBots.intro.turnOn")}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
