/** A deck to save as a PDF: its page, and the slides wanted by index, each with its notes when those are wanted too. */
export type SlidePdfRequest = { name: string; page: string; slides: { index: number; notes?: { title: string; html: string } }[] };
