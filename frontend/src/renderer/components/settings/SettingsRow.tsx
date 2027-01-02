import { Pencil, type AppIcon } from "@/components/app-icons";
import { useEffect, useRef, useState, type ComponentPropsWithoutRef, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { Pressable } from "../ui/pressable";

const ROW_CONTROL_SELECTOR = [
	"button",
	"a[href]",
	"input:not([type=hidden])",
	"select",
	"textarea",
	"[contenteditable]:not([contenteditable=false])",
	"[role=button]",
	"[role=link]",
	"[role=switch]",
	"[role=checkbox]",
	"[role=radio]",
	"[role=combobox]",
	"[role=slider]",
].join(",");
const TEXT_ENTRY_SELECTOR = "input:not([type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=range],[type=color],[type=file]), textarea, select, [contenteditable]:not([contenteditable=false])";
const POPUP_TRIGGER_SELECTOR = "[aria-haspopup]:not([aria-haspopup=false]), [role=combobox]";
const NOT_PRESSABLE_SELECTOR = ":disabled, [aria-disabled=true], [data-disabled], a[href], [data-variant=destructive], [data-variant=destructive-ghost]";

function hiddenInRow(control: HTMLElement, row: HTMLElement): boolean {
	const hidden = control.closest("[aria-hidden=true], [hidden], [inert]");
	return (hidden !== null && row.contains(hidden)) || control.checkVisibility?.() === false;
}

function rowControl(row: HTMLElement, slot: HTMLElement): HTMLElement | null {
	const controls = [...row.querySelectorAll<HTMLElement>(ROW_CONTROL_SELECTOR)].filter(
		(control) => !hiddenInRow(control, row) && !(control.matches("a[href]") && !slot.contains(control)),
	);
	const outermost = controls.filter((control) => !controls.some((other) => other !== control && other.contains(control)));
	const control = outermost.length === 1 ? outermost[0] : null;
	if (!control || !slot.contains(control) || control.matches(NOT_PRESSABLE_SELECTOR)) return null;
	return control;
}

function activateRowControl(control: HTMLElement) {
	if (control.matches(TEXT_ENTRY_SELECTOR)) {
		control.focus();
		return;
	}
	// Radix menus and selects open on a mouse press, not on click().
	if (control.matches(POPUP_TRIGGER_SELECTOR)) {
		const rect = control.getBoundingClientRect();
		const press: PointerEventInit = {
			bubbles: true,
			cancelable: true,
			button: 0,
			pointerType: "mouse",
			isPrimary: true,
			clientX: rect.left + rect.width / 2,
			clientY: rect.top + rect.height / 2,
		};
		control.dispatchEvent(typeof PointerEvent === "function" ? new PointerEvent("pointerdown", press) : new MouseEvent("pointerdown", press));
	}
	control.click();
}

function SettingsRowLabel({
	icon: Icon,
	leading,
	label,
	description,
}: {
	icon?: AppIcon;
	leading?: ReactNode;
	label: ReactNode;
	description?: ReactNode;
}) {
	const lead = leading ? (
		<div className="flex shrink-0 items-center self-center">{leading}</div>
	) : null;
	if (description === undefined) {
		return (
			<div className="flex min-w-0 flex-1 items-center gap-(--size-settings-row-icon-gap)" data-telemetry-zone="settings.row_label">
				{lead}
				{Icon ? <Icon className="size-icon-md shrink-0 text-settings-muted" aria-hidden="true" /> : null}
				<span className="min-w-0 truncate text-sm leading-5 text-settings-label">{label}</span>
			</div>
		);
	}
	return (
		<div className="flex min-w-0 flex-1 items-start gap-(--size-settings-row-icon-gap)" data-telemetry-zone="settings.row_label">
			{lead}
			{Icon ? <Icon className="mt-[2.5px] size-icon-md shrink-0 text-settings-muted" aria-hidden="true" /> : null}
			{/* flex-1: the column takes the width up to the control, so a full-width
			    child (the Updates progress track) spans it instead of shrink-wrapping
			    to the longest text line. */}
			<div className="min-w-0 flex-1">
				<div className="text-sm leading-5 text-settings-label">{label}</div>
				<div className="mt-0.5 text-pretty text-control leading-4 text-settings-muted">{description}</div>
			</div>
		</div>
	);
}

/**
 * The one settings row: label (14px) with an optional 13px muted description
 * directly under it, the control vertically centered at the trailing edge.
 * The text column is the flexible part: a label alone truncates, a
 * description wraps. The control slot does not shrink, so a control that
 * needs width (an Input) sets one, e.g. `w-80 max-w-full`.
 * Inside a `grouped` SettingsSection it is a card row that fits its content (10px vertical padding).
 *
 * `description` adds a sub-label under the row label for controls whose effect
 * is not obvious from the name alone — "Automatic updates" was read as "install
 * automatically" when it only governs downloading. It takes a node, so a live
 * status line can carry its own `role="status"` or an error tone
 * (`<span className="text-error">`).
 *
 * `icon` is a muted Lucide glyph; `leading` is any other leading visual, such
 * as an AgentAvatar (`size-7`). Other div attributes (id, data-*, tabIndex,
 * aria-labelledby) pass through to the row.
 */
export function SettingsRow({
	icon,
	leading,
	label,
	description,
	children,
	className,
	activatesControl = true,
	onClick,
	onPointerEnter,
	...rowProps
}: Omit<ComponentPropsWithoutRef<"div">, "children"> & {
	icon?: AppIcon;
	leading?: ReactNode;
	label: ReactNode;
	description?: ReactNode;
	children?: ReactNode;
	className?: string;
	/** False when the row's one button is destructive in a way its variant does not show (sign out, leave). */
	activatesControl?: boolean;
}) {
	const slotRef = useRef<HTMLDivElement>(null);
	const controlFor = (row: HTMLElement) => (activatesControl && slotRef.current ? rowControl(row, slotRef.current) : null);
	const onRowPointerEnter = (event: ReactPointerEvent<HTMLDivElement>) => {
		onPointerEnter?.(event);
		event.currentTarget.toggleAttribute("data-pointer-control", controlFor(event.currentTarget) !== null);
	};
	const onRowClick = (event: ReactMouseEvent<HTMLDivElement>) => {
		onClick?.(event);
		if (event.defaultPrevented || event.button !== 0 || event.detail > 1) return;
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		const row = event.currentTarget;
		const target = event.target;
		// React bubbles clicks out of portals (an open menu), so check the DOM.
		if (!(target instanceof Element) || !row.contains(target)) return;
		const pressed = target.closest(`${ROW_CONTROL_SELECTOR}, label, summary`);
		if (pressed && row.contains(pressed)) return;
		if (window.getSelection()?.isCollapsed === false) return;
		const control = controlFor(row);
		if (!control) return;
		event.preventDefault();
		activateRowControl(control);
	};
	return (
		<div
			data-telemetry-zone="settings.row"
			{...rowProps}
			onClick={onRowClick}
			onPointerEnter={onRowPointerEnter}
			className={cn(
				"settings-row-bar",
				className,
			)}
		>
			<SettingsRowLabel icon={icon} leading={leading} label={label} description={description} />
			{/* The text column takes the free space; the control keeps its own
			    width (capped at 60% of the row) so it never spills over the text.
			    Value/input caps resolve against the slot, so they are 100% here. */}
			<div
				ref={slotRef}
				className={cn(
					"flex max-w-[60%] shrink-0 items-center justify-end [--size-settings-inline-input-max-percent:100%] [--size-settings-row-value-max-percent:100%]",
					description !== undefined && "self-center",
				)}
			>
				{children}
			</div>
		</div>
	);
}

/** Idle value + pencil; the input bar appears only after click. */
export function SettingsInlineInput({
	id,
	label,
	value,
	onChange,
	onCommit,
	onCancel,
	placeholder,
	className,
}: {
	id: string;
	label: string;
	value: string;
	onChange: (value: string) => void;
	onCommit?: (value: string) => void;
	onCancel?: () => void;
	placeholder?: string;
	className?: string;
}) {
	const { t } = useTranslation();
	const [editing, setEditing] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!editing) return;
		const input = inputRef.current;
		if (!input) return;
		input.focus();
		input.select();
	}, [editing]);

	const finishEditing = () => {
		setEditing(false);
		onCommit?.(value);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Enter") {
			if (event.nativeEvent.isComposing || event.keyCode === 229) return;
			event.preventDefault();
			finishEditing();
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			setEditing(false);
			onCancel?.();
		}
	};

	if (!editing) {
		return (
			<Pressable
				className={cn("settings-inline-edit-trigger", className)}
				aria-label={t("settings.field.edit", { label })}
				onClick={() => setEditing(true)}
			>
				<span className="settings-row-value" title={value || placeholder}>
					{value || placeholder}
				</span>
				<Pencil className="settings-inline-edit-icon" aria-hidden="true" />
			</Pressable>
		);
	}

	return (
		<input
			ref={inputRef}
			id={id}
			aria-label={label}
			className={cn("settings-inline-edit-input", className)}
			value={value}
			onChange={(event) => onChange(event.target.value)}
			onBlur={finishEditing}
			onKeyDown={onKeyDown}
			placeholder={placeholder}
		/>
	);
}
