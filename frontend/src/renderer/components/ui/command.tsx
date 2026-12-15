"use client";

import type { UiSurface } from "@/lib/ui-surfaces";
import * as React from "react";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { Command as CommandPrimitive } from "cmdk";
import * as Dialog from "@radix-ui/react-dialog";
import { Search } from "@/components/app-icons";

import { cn } from "@/lib/utils";
import { useDocumentFlag } from "@/hooks/useElementFlag";
import { ShortcutCaps } from "./kbd";

const commandClassName = "flex w-full flex-col overflow-hidden rounded-[var(--radius-command-palette)] text-foreground outline-none";

/** The search field's look, shared by cmdk's input and a surface that runs its own list. */
const commandInputClassName =
	"flex h-control-sm min-w-0 flex-1 bg-transparent text-[length:var(--font-size-command-input)] leading-body text-foreground caret-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50";

function Command({ className, ...props }: React.ComponentProps<typeof CommandPrimitive>) {
	return (
		<CommandPrimitive
			data-slot="command"
			className={cn(commandClassName, className)}
			{...props}
		/>
	);
}

function CommandDialog({
	title = "Command palette",
	description = "Search projects, sessions, PRs, and commands",
	children,
	className,
	commandProps,
	contentProps,
	modal,
	open,
	plain = false,
	telemetrySurface,
	...props
}: React.ComponentProps<typeof Dialog.Root> & {
	title?: string;
	description?: string;
	className?: string;
	commandProps?: React.ComponentProps<typeof CommandPrimitive>;
	contentProps?: React.ComponentProps<typeof Dialog.Content>;
	/**
	 * The palette's surface without cmdk, for a body that owns its own list and
	 * keys (the archive list). Only `commandProps.className` applies.
	 */
	plain?: boolean;
	/** The usage-telemetry surface clicks inside the dialog count against. */
	telemetrySurface?: UiSurface;
}) {
	const { className: bodyClassName, ...restCommandProps } = commandProps ?? {};
	const nonModal = modal === false;
	// The page behind is blurred as one surface (styles.css), not sampled through
	// the scrim's backdrop filter: that re-blurs the whole window on every frame
	// the palette repaints, such as each card or row the pointer lights.
	useDocumentFlag("data-command-dialog-open", open === true);
	// No open or close animation: the palette is a keyboard tool opened
	// many times a day, and motion on a shortcut reads as delay.
	const content = (
		<Dialog.Content
			data-slot="command-dialog-content"
			aria-label={title}
			aria-modal={nonModal || undefined}
			data-telemetry-surface={telemetrySurface}
			{...contentProps}
			className={cn(
				"fixed left-1/2 top-command-palette z-overlay w-command-palette -translate-x-1/2 overflow-hidden rounded-[var(--radius-command-palette)] border border-[var(--color-border-command-palette)] overlay-glass text-foreground shadow-[var(--shadow-command-palette)] outline-none",
				className,
			)}
		>
			<Dialog.Title className="sr-only">{title}</Dialog.Title>
			<Dialog.Description className="sr-only">{description}</Dialog.Description>
			{plain ? (
				<div data-slot="command" className={cn(commandClassName, bodyClassName)}>
					{children}
				</div>
			) : (
				<Command
					className={cn(
						"**:[[cmdk-group-heading]]:px-[var(--size-command-pad-x)] **:[[cmdk-group-heading]]:pt-2 **:[[cmdk-group-heading]]:pb-1 **:[[cmdk-group-heading]]:text-caption **:[[cmdk-group-heading]]:font-medium **:[[cmdk-group-heading]]:text-muted-foreground **:[[cmdk-group]]:px-0",
						bodyClassName,
					)}
					{...restCommandProps}
				>
					{children}
				</Command>
			)}
		</Dialog.Content>
	);
	return (
		<Dialog.Root data-slot="command-dialog" modal={modal} open={open} {...props}>
			<Dialog.Portal>
				{nonModal ? (
					<>
						<div
							data-slot="command-dialog-overlay"
							className="dialog-overlay"
							onWheel={(event) => event.preventDefault()}
						/>
						<FocusScope loop trapped>{content}</FocusScope>
					</>
				) : (
					<>
						<Dialog.Overlay
							data-slot="command-dialog-overlay"
							className="dialog-overlay"
						/>
						{content}
					</>
				)}
			</Dialog.Portal>
		</Dialog.Root>
	);
}

function CommandInput({
	className,
	leading,
	trailing,
	...props
}: React.ComponentProps<typeof CommandPrimitive.Input> & {
	/** Replaces the search glyph, such as with a back button in a nested view. */
	leading?: React.ReactNode;
	/** Sits at the end of the field: a search spinner, the current scope. */
	trailing?: React.ReactNode;
}) {
	return (
		<CommandBar data-slot="command-input-wrapper" cmdk-input-wrapper="">
			{leading ?? <Search className="size-icon-md shrink-0 text-muted-foreground" aria-hidden="true" />}
			<CommandPrimitive.Input
				data-slot="command-input"
				className={cn(commandInputClassName, className)}
				{...props}
			/>
			{trailing}
		</CommandBar>
	);
}

/**
 * The palette's top bar. The search field and any view that replaces it (such
 * as New task) share it, so the bar keeps its height and the text its place.
 */
function CommandBar({ className, ...props }: React.ComponentProps<"div"> & { "cmdk-input-wrapper"?: string }) {
	return <div className={cn("flex items-center gap-2.5 px-[var(--size-command-pad-x)] pt-3 pb-1.5", className)} {...props} />;
}

function CommandList({ className, ...props }: React.ComponentProps<typeof CommandPrimitive.List>) {
	return (
		<CommandPrimitive.List
			data-slot="command-list"
			className={cn(
				"max-h-command-palette-list scrollbar-none scroll-py-1.5 overflow-y-auto overflow-x-hidden overscroll-contain pb-1.5 outline-none",
				className,
			)}
			{...props}
		/>
	);
}

function CommandEmpty({ ...props }: React.ComponentProps<typeof CommandPrimitive.Empty>) {
	return (
		<CommandPrimitive.Empty
			data-slot="command-empty"
			className="px-[var(--size-command-pad-x)] py-8 text-center text-control text-muted-foreground"
			{...props}
		/>
	);
}

function CommandGroup({ className, ...props }: React.ComponentProps<typeof CommandPrimitive.Group>) {
	return <CommandPrimitive.Group data-slot="command-group" className={cn("overflow-hidden", className)} {...props} />;
}

/** A palette row's look, shared by cmdk's item and a surface that runs its own list (the archive). */
const commandRowClassName =
	"group/command-item relative mx-[var(--size-command-item-inset)] flex min-h-control-md select-none items-center gap-2.5 rounded-md py-1 pr-2.5 pl-2.5 text-sm leading-body-md text-foreground outline-none data-[selected=true]:bg-[var(--color-bg-command-item-active)]";

function CommandItem({ className, ...props }: React.ComponentProps<typeof CommandPrimitive.Item>) {
	return (
		<CommandPrimitive.Item
			data-slot="command-item"
			className={cn(
				commandRowClassName,
				"data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50",
				"[&_svg]:size-icon-md [&_svg]:shrink-0 [&_svg]:text-muted-foreground data-[selected=true]:[&_svg]:text-foreground",
				className,
			)}
			{...props}
		/>
	);
}

/**
 * Keys for a command. Rows show bare glyphs (⇧⌘O) so they read as a hint, not
 * a control; the footer shows each key as a small cap.
 */
function CommandShortcut({ keys, variant = "glyphs", className }: { keys: readonly string[]; variant?: "glyphs" | "caps"; className?: string }) {
	if (variant === "glyphs") {
		return (
			<span
				data-slot="command-shortcut"
				className={cn("shrink-0 font-sans text-control tracking-wide text-muted-foreground group-data-[selected=true]/command-item:text-muted-foreground", className)}
				aria-hidden="true"
			>
				{keys.every((key) => key.length === 1) ? keys.join("") : keys.join("+")}
			</span>
		);
	}
	return <ShortcutCaps keys={keys} className={className} />;
}

function CommandFooter({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="command-footer"
			className={cn(
				"flex h-control-lg items-center gap-3.5 bg-interactive-hover px-[var(--size-command-pad-x)] text-caption text-muted-foreground",
				className,
			)}
			{...props}
		/>
	);
}

export {
	commandInputClassName,
	commandRowClassName,
	Command,
	CommandDialog,
	CommandBar,
	CommandInput,
	CommandList,
	CommandEmpty,
	CommandGroup,
	CommandItem,
	CommandShortcut,
	CommandFooter,
};
