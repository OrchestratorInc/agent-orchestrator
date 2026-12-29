import { type Dispatch, type KeyboardEvent, type MouseEvent, type ReactNode, type SetStateAction, useRef } from "react";
import { DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "./ui/dropdown-menu";

/**
 * A menu row whose chevron opens a list beside it. With `onTriggerSelect`, a
 * click, Enter or Space on the row still runs it as a plain row would; → opens the list.
 */
export function ListSubmenu({ children, empty, onOpenChange, onTriggerSelect, search, testId, trigger, triggerTestId }: {
	children: ReactNode;
	empty?: string;
	onOpenChange?: (open: boolean) => void;
	onTriggerSelect?: () => void;
	search?: { label: string; query: string; setQuery: Dispatch<SetStateAction<string>> };
	testId: string;
	trigger: ReactNode;
	triggerTestId?: string;
}) {
	const searchRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const typeIntoSearch = (event: KeyboardEvent) => {
		if (!search || event.target === searchRef.current || event.nativeEvent.isComposing) return;
		if (event.key === "Backspace") {
			event.preventDefault();
			searchRef.current?.focus();
			search.setQuery((current) => current.slice(0, -1));
			return;
		}
		if (event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
			event.preventDefault();
			event.stopPropagation();
			searchRef.current?.focus();
			search.setQuery((current) => current + event.key);
		}
	};
	const selectTrigger = onTriggerSelect
		? {
			onClick: (event: MouseEvent) => {
				event.preventDefault();
				onTriggerSelect();
			},
			onKeyDown: (event: KeyboardEvent) => {
				if (event.key !== "Enter" && event.key !== " ") return;
				event.preventDefault();
				onTriggerSelect();
			},
		}
		: {};
	return (
		<DropdownMenuSub onOpenChange={onOpenChange}>
			<DropdownMenuSubTrigger data-testid={triggerTestId ?? `${testId}-trigger`} {...selectTrigger}>
				{trigger}
			</DropdownMenuSubTrigger>
			<DropdownMenuSubContent
				className="max-h-96 w-72"
				data-browser-native-overlay="true"
				data-testid={testId}
				onKeyDown={search ? typeIntoSearch : undefined}
			>
				{search ? (
					<div
						className="shrink-0 pb-1"
						onKeyDown={(event) => {
							if (event.nativeEvent.isComposing) {
								event.stopPropagation();
								return;
							}
							if (event.key === "Escape" || (event.key === "ArrowLeft" && !search.query)) return;
							event.stopPropagation();
							if (event.key === "Enter") {
								event.preventDefault();
								listRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.click();
								return;
							}
							if (event.key === "ArrowDown" || event.key === "ArrowUp") {
								event.preventDefault();
								const items = listRef.current?.querySelectorAll<HTMLElement>("[role=menuitem]");
								(event.key === "ArrowDown" ? items?.[0] : items?.[items.length - 1])?.focus();
							}
						}}
					>
						<input
							aria-label={search.label}
							className="menu-search-input h-control-md! px-2! text-xs!"
							onChange={(event) => search.setQuery(event.target.value)}
							placeholder={search.label}
							ref={searchRef}
							type="search"
							value={search.query}
						/>
					</div>
				) : null}
				<div className="flex min-h-0 flex-col gap-px overflow-y-auto overscroll-contain" ref={listRef}>
					{empty ? (
						<p className="px-2 py-1.5 text-control text-muted-foreground" role="status">{empty}</p>
					) : children}
				</div>
			</DropdownMenuSubContent>
		</DropdownMenuSub>
	);
}
