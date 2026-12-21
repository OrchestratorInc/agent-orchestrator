import { useEffect, useRef, useState, type RefObject } from "react";
import { codeSelectionRange } from "./useCodeSelection";

export function hasCodeSelection(container: HTMLElement | null): boolean {
	return Boolean(
		container &&
			[...container.querySelectorAll<HTMLElement>("diffs-container")].some(
				(host) => codeSelectionRange(host),
			),
	);
}

/** Keep content from an in-flight refresh pending until the native selection ends.
 * Pausing refetch alone cannot cancel a response already in flight.
 */
export function useSelectionSnapshot<T>(
	container: RefObject<HTMLDivElement | null>,
	value: T,
	identity: string,
): T {
	const snapshot = useRef({ value, identity });
	const [selected, setSelected] = useState(false);
	const selectedRef = useRef(false);
	selectedRef.current = selected;
	useEffect(() => {
		const update = () => setSelected(hasCodeSelection(container.current));
		const onSelectionChange = () => {
			if (!selectedRef.current) {
				const active = document.activeElement;
				if (active instanceof Element && active.closest('[contenteditable="true"], input, textarea')) return;
			}
			update();
		};
		update();
		document.addEventListener("selectionchange", onSelectionChange);
		document.addEventListener("pointerup", update);
		return () => {
			document.removeEventListener("selectionchange", onSelectionChange);
			document.removeEventListener("pointerup", update);
		};
	}, [container, identity]);
	if (snapshot.current.identity !== identity || !selected)
		snapshot.current = { value, identity };
	return snapshot.current.value;
}
