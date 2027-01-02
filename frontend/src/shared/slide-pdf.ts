/** A deck to save as a PDF: its page, its file as the slides were picked from, and the slides wanted by index, each with its notes when those are wanted too. */
export type SlidePdfRequest = { name: string; page: string; file: { url: string; content: string }; slides: { index: number; notes?: { title: string; html: string } }[] };
