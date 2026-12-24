const documentTexts = new WeakMap<Element, () => Promise<string>>();

/** Fired on the view's element once its text can be read. */
export const PDF_DOCUMENT_TEXT_EVENT = "ao-pdf-document-text";

/** Lets a PDF view's whole text be read, once, while `element` shows it. */
export function registerPdfDocumentText(element: Element, read: () => Promise<string>): () => void {
	let text: Promise<string> | undefined;
	documentTexts.set(element, () => (text ??= read()));
	element.dispatchEvent(new Event(PDF_DOCUMENT_TEXT_EVENT, { bubbles: true }));
	return () => {
		documentTexts.delete(element);
	};
}

/** A PDF view's whole text, every page's: its drawn pages hold only their own. Unset while it loads. */
export function pdfDocumentText(element: Element): Promise<string> | undefined {
	return documentTexts.get(element)?.();
}
