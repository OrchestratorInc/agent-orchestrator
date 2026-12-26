import { createContext, useContext, useState } from "react";

/** Tells the timeline the reader is opening a row, so it stops following the newest output past it. */
export const ReaderOpens = createContext<() => void>(() => {});

/** A row's open state and its toggle. */
export function useDisclosure(initial = false): [boolean, () => void] {
	const [open, setOpen] = useState(initial);
	const readerOpens = useContext(ReaderOpens);
	return [open, () => {
		if (!open) readerOpens();
		setOpen(!open);
	}];
}
