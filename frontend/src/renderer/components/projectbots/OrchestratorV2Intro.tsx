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
 * Shown when the Orchestrator V2 switch turns on: the bots, and an example of
 * what they do. Got it keeps V2; Not now turns it back off. Escape only closes
 * it, leaving V2 on.
 */
export function OrchestratorV2Intro({ open, onOpenChange, onContinue, onNotNow }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Got it. Without it, Got it only closes. */
	onContinue?: () => void;
	/** Not now: back to V1. Without it, the button is left out. */
	onNotNow?: () => void;
}) {
	const { t } = useTranslation();
	const gotIt = useRef<HTMLButtonElement>(null);
	// The switch opens it from code, with no trigger for Radix to return focus to.
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className={settingsDialogContentClass}
				data-dialog-layout="confirm"
				data-dialog-size="wide"
				showCloseButton={false}
				// It opens on Got it, so Enter keeps what the switch just turned on.
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					gotIt.current?.focus();
				}}
				onCloseAutoFocus={restoreFocusOnClose}
			>
				<BotCast />
				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0")}>
					<DialogTitle>{t("projectBots.intro.title")}</DialogTitle>
					<DialogDescription className="text-settings-muted">{t("projectBots.intro.description")}</DialogDescription>
				</div>
				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "border-t-0")}>
					{onNotNow ? (
						<Button type="button" variant="secondary" onClick={onNotNow}>
							{t("projectBots.intro.notNow")}
						</Button>
					) : null}
					<Button ref={gotIt} type="button" variant="primary" onClick={() => (onContinue ? onContinue() : onOpenChange(false))}>
						{t("projectBots.intro.gotIt")}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
