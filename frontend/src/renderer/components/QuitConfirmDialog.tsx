import { useRef } from "react";
import { CornerDownLeft } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import type { QuitRisk } from "../../shared/quit-risk";
import { ConfirmDialog } from "./ConfirmDialog";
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

export function QuitConfirmDialog({
	open,
	keepsRunning = false,
	work,
	onResolve,
}: {
	open: boolean;
	keepsRunning?: boolean;
	work?: QuitRisk;
	onResolve: (confirmed: boolean) => void;
}) {
	const { t } = useTranslation();
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	const quitRef = useRef<HTMLButtonElement>(null);

	if (work) {
		return (
			<ConfirmDialog
				open={open}
				title={t("quitConfirm.title")}
				description={t(work.incomplete ? "quitConfirm.unknown" : "quitConfirm.stopsWork")}
				confirmLabel={t("quitConfirm.quit")}
				destructive
				initialFocus="cancel"
				onOpenChange={(next) => { if (!next) onResolve(false); }}
				onConfirm={() => onResolve(true)}
			>
				{work.sessions.length > 0 && (
					<ul className="space-y-2 text-control">
						{work.sessions.map((session) => (
							<li key={session.id} className="break-words">
								<span className="font-medium">{session.title}</span>
								{session.tasks.length > 0 && (
									<div className="text-label text-muted-foreground">
										{t("backgroundTasks.title")} · {session.tasks.join(", ")}
									</div>
								)}
							</li>
						))}
					</ul>
				)}
			</ConfirmDialog>
		);
	}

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
