import { useEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import { GHOST_PILL_CLASS } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { openOnKeyMoveOnly } from "./EditorTool";

/**
 * A number in an editor's toolbar, as quiet as the tools beside it until
 * pointed at or typed in. Typing keeps it on Enter or when left; arrow keys
 * step it (Shift by ten), previewing while held and keeping it on release.
 */
export function NumberField({ className, label, max = Number.POSITIVE_INFINITY, min = Number.NEGATIVE_INFINITY, onChange, step = 1, unit, value }: {
	className?: string;
	label: string;
	max?: number;
	min?: number;
	onChange: (value: number, change: { commit: boolean }) => void;
	step?: number;
	unit?: string;
	/** Null when there are several different values. */
	value: number | null;
}) {
	const shown = value === null ? "" : String(value);
	const [draft, setDraft] = useState(shown);
	const stepped = useRef<number | null>(null);
	useEffect(() => setDraft(shown), [shown]);
	const fit = (n: number) => Math.min(max, Math.max(min, Math.round(n / step) * step));
	const keep = () => {
		const typed = Number.parseFloat(draft);
		if (!Number.isFinite(typed)) return setDraft(shown);
		const next = fit(typed);
		setDraft(String(next));
		if (next !== value) onChange(next, { commit: true });
	};
	return (
		<Tooltip>
			<TooltipTrigger asChild onFocus={openOnKeyMoveOnly}>
				<label
					className={cn(
						GHOST_PILL_CLASS,
						"flex h-control-sm cursor-text items-center rounded-(--radius-control) px-1.5 text-control text-foreground focus-within:before:inset-0 focus-within:before:opacity-100",
						className,
					)}
				>
					<input
						aria-label={label}
						className="w-full min-w-0 bg-transparent text-center tabular-nums outline-none"
						data-field="inline"
						inputMode="decimal"
						onBlur={() => {
							const held = stepped.current;
							stepped.current = null;
							if (held === null) keep();
							else onChange(held, { commit: true });
						}}
						onChange={(event) => setDraft(event.target.value)}
						onFocus={(event) => event.currentTarget.select()}
						onKeyDown={(event) => {
							if (event.key === "Enter") {
								keep();
								event.currentTarget.select();
								return;
							}
							if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
							event.preventDefault();
							const from = stepped.current ?? Number.parseFloat(draft);
							const next = fit((Number.isFinite(from) ? from : 0) + (event.key === "ArrowUp" ? 1 : -1) * step * (event.shiftKey ? 10 : 1));
							stepped.current = next;
							setDraft(String(next));
							onChange(next, { commit: false });
						}}
						onKeyUp={(event) => {
							if ((event.key !== "ArrowUp" && event.key !== "ArrowDown") || stepped.current === null) return;
							const next = stepped.current;
							stepped.current = null;
							onChange(next, { commit: true });
						}}
						value={draft}
					/>
					{unit ? <span aria-hidden="true" className="text-muted-foreground">{unit}</span> : null}
				</label>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}
