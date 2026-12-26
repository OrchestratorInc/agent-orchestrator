"use client";

import * as React from "react";
import { XIcon } from "@/components/app-icons";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useTranslation } from "react-i18next";

import { cn } from "@/lib/utils";

function Dialog({ ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
	return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
	return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
	return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
	return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

/** The one scrim behind every dialog. */
function DialogOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
	return (
		<DialogPrimitive.Overlay
			data-slot="dialog-overlay"
			className={cn(
				"dialog-overlay data-[state=open]:animate-overlay-in data-[state=closed]:animate-overlay-out motion-reduce:animate-none",
				className,
			)}
			{...props}
		/>
	);
}

/**
 * The one dialog frame. Every modal's background, edge, corner, shadow and
 * text colour come from here, so a dialog chooses only its size and layout.
 * Interface v2 retunes the tokens (styles.css), never a dialog.
 *   frame  the standard modal surface
 *   glass  the shared overlay glass (DESIGN.md names the surfaces allowed it)
 *   bare   no surface, filling the window (the attachment viewer); the
 *          media is the content, and it keeps its own open animation
 */
const DIALOG_SURFACE = {
	frame: "rounded-(--radius-settings-dialog-lg) border border-(--color-border-settings-dialog) bg-popover text-foreground shadow-(--shadow-settings-dialog)",
	glass: "overlay-glass rounded-(--radius-settings-dialog-lg) border border-(--color-border-overlay) text-foreground shadow-(--shadow-popover)",
	bare: "",
} as const;

export type DialogSurface = keyof typeof DIALOG_SURFACE;

export const settingsDialogContentClass =
	"flex max-h-[min(var(--size-settings-dialog-max-h),calc(100svh-var(--space-8)))] w-[min(var(--size-settings-dialog),calc(100vw-var(--space-8)))] max-w-none flex-col gap-0 overflow-hidden p-0";

const DIALOG_SIZE = {
	default: "",
	settings: settingsDialogContentClass,
	artifact: "h-[min(52rem,calc(100svh_-_var(--size-toolbar)_-_var(--size-toolbar)_-_var(--space-8)))] max-h-none w-[min(72rem,calc(100vw-var(--space-8)))] max-w-none gap-0 overflow-hidden p-0",
} as const;

export type DialogSize = keyof typeof DIALOG_SIZE;

const DIALOG_MOTION = "outline-none data-[state=open]:animate-modal-in data-[state=closed]:animate-modal-out motion-reduce:animate-none";
const DIALOG_CENTERED = `fixed left-[50%] top-[50%] z-overlay flex w-full max-w-lg translate-x-[-50%] translate-y-[-50%] flex-col gap-4 p-4 ${DIALOG_MOTION}`;
const DIALOG_FULL_WINDOW = `fixed inset-0 z-overlay ${DIALOG_MOTION}`;

function DialogContent({
	className,
	children,
	overlay,
	portalContainer,
	showCloseButton = true,
	size = "default",
	surface = "frame",
	...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
	overlay?: React.ReactNode | false;
	portalContainer?: HTMLElement | null;
	showCloseButton?: boolean;
	size?: DialogSize;
	surface?: DialogSurface;
}) {
	const { t } = useTranslation();
	return (
		<DialogPortal container={portalContainer}>
			{overlay === undefined ? <DialogOverlay /> : overlay}
			<DialogPrimitive.Content
				data-slot="dialog-content"
				data-dialog-surface={surface}
				data-has-dialog-x={showCloseButton ? "" : undefined}
				className={cn(surface === "bare" ? DIALOG_FULL_WINDOW : DIALOG_CENTERED, DIALOG_SIZE[size], className, DIALOG_SURFACE[surface])}
				{...props}
			>
				{children}
				{showCloseButton && (
					<DialogPrimitive.Close data-slot="dialog-close" data-dialog-x="" className="absolute top-4 right-4 rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:outline-hidden disabled:pointer-events-none data-[state=open]:bg-secondary">
						<XIcon className="size-icon-md" />
						<span className="sr-only">{t("common.close")}</span>
					</DialogPrimitive.Close>
				)}
			</DialogPrimitive.Content>
		</DialogPortal>
	);
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
	return <div data-slot="dialog-header" data-dialog-header="" className={cn("flex flex-col gap-1.5 p-0", className)} {...props} />;
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
	return <div data-slot="dialog-footer" className={cn("mt-auto flex flex-col gap-2 p-0", className)} {...props} />;
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
	return (
		<DialogPrimitive.Title
			data-slot="dialog-title"
			data-dialog-title=""
			className={cn("font-semibold text-foreground", className)}
			{...props}
		/>
	);
}

function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
	return (
		<DialogPrimitive.Description
			data-slot="dialog-description"
			className={cn("text-sm text-muted-foreground", className)}
			{...props}
		/>
	);
}

export {
	Dialog,
	DialogTrigger,
	DialogPortal,
	DialogClose,
	DialogOverlay,
	DialogContent,
	DialogHeader,
	DialogFooter,
	DialogTitle,
	DialogDescription,
};

// Dialog sections: the header, body and footer every dialog uses, so they all
// share the same spacing and typography. Every value resolves to a design
// token; no raw pixel values here.
// Size and layout only: the frame itself is DialogContent's.
export const settingsDialogHeaderClass =
	"dialog-section-header flex shrink-0 flex-col gap-1 border-b border-(--color-border-settings-dialog-header) p-(--size-modal-padding)";

export const settingsDialogBodyClass =
	"dialog-section-body flex min-h-0 flex-col gap-4 overflow-y-auto p-(--size-modal-padding) settings-thin-scrollbar";

export const settingsDialogFooterClass =
	"dialog-section-footer flex shrink-0 flex-wrap items-center justify-end gap-3 border-t border-[var(--color-border-settings-dialog-header)] p-(--size-modal-padding)";
