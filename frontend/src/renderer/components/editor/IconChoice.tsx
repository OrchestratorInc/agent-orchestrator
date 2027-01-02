import { useState, type ReactNode } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { EditorTool } from "./EditorTool";

export type IconOption<T extends string> = { value: T; icon: ReactNode; label: string };

/**
 * One of a few choices shown as pictures: the trigger wears the current one,
 * and opens them in a row, the current one pressed. For alignment, corners,
 * shapes and sizes, anything a picture says better than a word.
 */
export function IconChoice<T extends string>({ label, onPick, options, pressed, side = "top", trigger, value }: {
	label: string;
	onPick: (value: T) => void;
	options: readonly IconOption<T>[];
	/** For a choice that is itself a tool: whether that tool is the one in use. */
	pressed?: boolean;
	side?: "top" | "bottom";
	/** The trigger's picture when no option is current, or always for a tool that adds rather than sets. */
	trigger?: ReactNode;
	value?: T | null;
}) {
	const [open, setOpen] = useState(false);
	const current = options.find((option) => option.value === value);
	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger asChild>
				<EditorTool label={label} menu pressed={pressed} side={side}>{trigger ?? current?.icon ?? options[0]?.icon}</EditorTool>
			</PopoverTrigger>
			<PopoverContent
				align="start"
				aria-label={label}
				// oxlint-disable-next-line shadcn/no-restyle -- a compact editor menu: its rows sit 4px in, so their corners stay concentric with the popover's, 1px apart as in option menus
				className="flex items-center gap-px p-1"
				data-browser-native-overlay="true"
				role="toolbar"
				side={side}
			>
				{options.map((option) => (
					<EditorTool
						key={option.value}
						label={option.label}
						onClick={() => {
							setOpen(false);
							onPick(option.value);
						}}
						pressed={value === undefined ? undefined : option.value === value}
						side={side}
					>
						{option.icon}
					</EditorTool>
				))}
			</PopoverContent>
		</Popover>
	);
}
