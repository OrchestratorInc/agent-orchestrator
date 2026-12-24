import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { Button } from "./ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogOverlay,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";

type ConfirmDialogProps = {
	open: boolean;
	title: string;
	description: Exclude<React.ReactNode, number | bigint>;
	confirmLabel: string;
	/** Screen-reader name for the confirm button when "Confirm" alone is vague. */
	confirmAriaLabel?: string;
	/** Defaults to "Cancel". */
	cancelLabel?: string;
	destructive?: boolean;
	/**
	 * Which button takes focus on open (default: confirm). Pass "cancel" when a
	 * repeated Enter from the control that opened the dialog would discard the
	 * user's work, so it has to be a deliberate choice.
	 */
	initialFocus?: "cancel" | "confirm";
	/** Options shown between the description and the buttons. */
	children?: React.ReactNode;
	/** Starts here rather than on a button, for a dialog with a field to fill. */
	initialFocusRef?: React.RefObject<HTMLElement | null>;
	busy?: boolean;
	busyLabel?: string;
	onCloseAutoFocus?: (event: Event) => void;
	confirmDisabled?: boolean;
	error?: string | null;
	onConfirm: () => void;
	onOpenChange: (open: boolean) => void;
};

export function ConfirmDialog({
	open,
	title,
	description,
	confirmLabel,
	confirmAriaLabel,
	cancelLabel,
	destructive,
	initialFocus,
	children,
	initialFocusRef,
	busy,
	busyLabel,
	onCloseAutoFocus,
	confirmDisabled,
	error,
	onConfirm,
	onOpenChange,
}: ConfirmDialogProps) {
	const { t } = useTranslation();
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	const cancelRef = useRef<HTMLButtonElement>(null);
	const confirmRef = useRef<HTMLButtonElement>(null);

	return (
		<Dialog open={open} onOpenChange={(next) => { if (busy && !next) return; onOpenChange(next); }}>
			<DialogContent
				{...(description ? {} : { "aria-describedby": undefined })}
				aria-busy={busy || undefined}
				data-dialog-layout="confirm"
				showCloseButton={false}
				className={cn(settingsDialogContentClass, "w-[min(420px,calc(100vw-24px))]")}
				// React portals re-dispatch synthetic events up the React tree, not the
				// DOM tree, so a confirm rendered from inside a clickable row or card
				// would otherwise also trigger that ancestor's onClick (opening the very
				// session being confirmed). The modal — dimmed backdrop included — owns
				// its own clicks, right-clicks included. Radix still dismisses on the
				// native pointerdown.
				onClick={(event) => event.stopPropagation()}
				onContextMenu={(event) => event.stopPropagation()}
				onOpenAutoFocus={(event) => {
					// Start on the confirm button (or Cancel when asked), not the close X,
					// so Enter confirms what the person just asked for; Escape cancels. A disabled button can't
					// take focus, which would leave it behind the dialog: then Cancel, or
					// Radix's own choice.
					const preferred = initialFocus === "cancel" ? cancelRef.current : confirmRef.current;
					const target = initialFocusRef?.current ?? (preferred && !preferred.disabled
						? preferred
						: [cancelRef.current, confirmRef.current].find((button) => button && !button.disabled));
					if (!target) return;
					event.preventDefault();
					target.focus();
				}}
				onCloseAutoFocus={onCloseAutoFocus ?? restoreFocusOnClose}
				overlay={<DialogOverlay onClick={(event) => event.stopPropagation()} onContextMenu={(event) => event.stopPropagation()} />}
			>

				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0 p-5")}>
					<DialogTitle className="settings-dialog-title text-base">{title}</DialogTitle>
					{description ? (
						<DialogDescription asChild>
							<div className="text-control leading-5 text-settings-muted">{description}</div>
						</DialogDescription>
					) : null}
				</div>

				{children ? <div data-slot="dialog-body" className={cn(settingsDialogBodyClass, "px-5 pt-0 pb-3")}>{children}</div> : null}
				{busy && busyLabel ? <span role="status" aria-live="polite" className="sr-only">{busyLabel}</span> : null}

				{error ? (
					<div data-slot="dialog-body" className={cn(settingsDialogBodyClass, "px-5 pt-0 pb-3")}>
						<p role="alert" className="text-caption leading-4 text-error">
							{error}
						</p>
					</div>
				) : null}

				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "gap-2 border-t-0 p-4 pt-1")}>
					<DialogClose asChild>
						<Button ref={cancelRef} type="button" variant="secondary" disabled={busy}>
							{cancelLabel ?? t("confirm.cancel")}
						</Button>
					</DialogClose>
					<Button
						ref={confirmRef}
						aria-label={confirmAriaLabel}
						type="button"
						variant={destructive ? "destructive" : "primary"}
						loading={busy}
						loadingLabel={busyLabel}
						disabled={confirmDisabled}
						onClick={onConfirm}
					>
						{confirmLabel}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
