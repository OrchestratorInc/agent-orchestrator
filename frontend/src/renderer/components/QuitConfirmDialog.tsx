import { useRef } from "react";
import { CornerDownLeft } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { Button } from "./ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";

// Shown on ⌘Q (macOS). ConfirmDialog's confirm layout, but each action names
// its key (Esc cancels, Return quits), since the dialog is always opened from
// the keyboard. Quit starts focused so Return confirms. With the menu bar icon
// up, Quit only closes the window, so the body says AO keeps running instead
// of asking again.
export function QuitConfirmDialog({
	open,
	keepsRunning = false,
	onResolve,
}: {
	open: boolean;
	keepsRunning?: boolean;
	onResolve: (confirmed: boolean) => void;
}) {
	const { t } = useTranslation();
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	const quitRef = useRef<HTMLButtonElement>(null);

	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next) onResolve(false); }}>
			<DialogContent
				data-dialog-layout="confirm"
				showCloseButton={false}
				className={cn(settingsDialogContentClass, "w-[min(420px,calc(100vw-24px))]")}
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					quitRef.current?.focus();
				}}
				onCloseAutoFocus={restoreFocusOnClose}
			>
				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0 p-5")}>
					<DialogTitle className="settings-dialog-title text-base">{t("quitConfirm.title")}</DialogTitle>
					<DialogDescription className="text-control leading-5 text-settings-muted">
						{t(keepsRunning ? "quitConfirm.bodyKeepsRunning" : "quitConfirm.body")}
					</DialogDescription>
				</div>

				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "gap-2 border-t-0 p-4 pt-1")}>
					<DialogClose asChild>
						<Button type="button" variant="secondary" aria-keyshortcuts="Escape" className="gap-2">
							{t("confirm.cancel")}
							<kbd aria-hidden="true" className="font-sans text-caption text-muted-foreground">Esc</kbd>
						</Button>
					</DialogClose>
					<Button
						ref={quitRef}
						type="button"
						variant="primary"
						aria-keyshortcuts="Enter"
						onClick={() => onResolve(true)}
					>
						{t("quitConfirm.quit")}
						<CornerDownLeft aria-hidden="true" className="size-icon-sm opacity-80" />
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
