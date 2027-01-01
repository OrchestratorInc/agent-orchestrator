import { useLayoutEffect, useRef } from "react";
import { cn } from "../../lib/utils";
import { useBoard } from "./board-context";

const typedText = (element: HTMLElement) => element.innerText.replace(/\u00a0/g, " ").replace(/\n$/, "");

/** An item's words, typed in place while it is the one being edited. */
export function BoardText({ className, id, label, line = false, text }: {
	className?: string;
	id: string;
	label: string;
	/** One line, which Enter finishes. */
	line?: boolean;
	text: string;
}) {
	const { editing } = useBoard();
	return editing === id
		? <BoardTextField className={className} id={id} label={label} line={line} text={text} />
		: <span className={cn("board-text", className)}>{text}</span>;
}

function BoardTextField({ className, id, label, line, text }: { className?: string; id: string; label: string; line: boolean; text: string }) {
	const { edit, onHandover, writeText } = useBoard();
	const field = useRef<HTMLSpanElement>(null);
	const written = useRef(text);
	const typed = useRef(text);
	const save = useRef(() => undefined as void);
	useLayoutEffect(() => {
		save.current = () => {
			const before = written.current;
			const after = typed.current.trim();
			if (after === before.trim()) return;
			written.current = after;
			writeText(id, before, after);
		};
	});
	useLayoutEffect(() => {
		const element = field.current!;
		element.textContent = written.current;
		element.focus({ preventScroll: true });
		const selection = window.getSelection();
		selection?.selectAllChildren(element);
		return onHandover(() => save.current());
	}, [onHandover]);
	return (
		<span
			aria-label={label}
			className={cn("board-text nodrag nopan nowheel cursor-text select-text outline-none", className)}
			contentEditable="plaintext-only"
			onBlur={() => edit(null)}
			onInput={(event) => { typed.current = typedText(event.currentTarget); }}
			onKeyDown={(event) => {
				event.stopPropagation();
				if (event.nativeEvent.isComposing) return;
				if (event.key !== "Escape" && !(event.key === "Enter" && (line || event.metaKey || event.ctrlKey))) return;
				event.preventDefault();
				event.currentTarget.blur();
			}}
			ref={field}
			role="textbox"
			spellCheck={false}
			suppressContentEditableWarning
			tabIndex={0}
		/>
	);
}
