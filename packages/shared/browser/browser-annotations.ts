export const MAX_BROWSER_ANNOTATION_MESSAGE_LENGTH = 4_096;

export const MAX_BROWSER_ANNOTATION_BODY_LENGTH = 1_400;
export const MAX_BROWSER_ANNOTATION_TEXT_LENGTH = 700;

export type BrowserAnnotationSize = { width: number; height: number };
export type BrowserAnnotationRect = BrowserAnnotationSize & { x: number; y: number };

export type BrowserAnnotationComputedStyle = Partial<{
	display: string;
	position: string;
	color: string;
	backgroundColor: string;
	fontFamily: string;
	fontSize: string;
	fontWeight: string;
	opacity: string;
	borderColor: string;
	borderWidth: string;
	borderRadius: string;
	padding: string;
	margin: string;
	width: string;
	height: string;
	flexDirection: string;
	alignItems: string;
	justifyContent: string;
	columnGap: string;
	rowGap: string;
}>;

export type BrowserAnnotationContext = {
	url: string;
	title?: string;
	tag: string;
	id?: string;
	testId?: string;
	role?: string;
	classes: string[];
	selector: string;
	size: BrowserAnnotationSize;
	rect: BrowserAnnotationRect;
	visibleText?: string;
	selectedText?: string;
	ariaLabel?: string;
	computedStyle: BrowserAnnotationComputedStyle;
};

export type BrowserAnnotationTarget = { context: BrowserAnnotationContext };

export type BrowserAdjustmentProperty =
	| "textContent"
	| "color"
	| "fontFamily"
	| "fontSize"
	| "fontWeight"
	| "opacity"
	| "backgroundColor"
	| "borderColor"
	| "borderWidth"
	| "borderRadius"
	| "width"
	| "height"
	| "aspectRatio"
	| "margin"
	| "marginTop"
	| "marginRight"
	| "marginBottom"
	| "marginLeft"
	| "padding"
	| "paddingTop"
	| "paddingRight"
	| "paddingBottom"
	| "paddingLeft"
	| "flexDirection"
	| "alignItems"
	| "justifyContent"
	| "columnGap"
	| "rowGap";

export type BrowserStyleAdjustment = {
	property: BrowserAdjustmentProperty;
	previousValue: string;
	value: string;
};

export type BrowserAnnotationKind = "comment" | "adjustment";

export type BrowserSavedAnnotation = {
	id: string;
	number: number;
	kind: BrowserAnnotationKind;
	body: string;
	target: BrowserAnnotationTarget;
	adjustments: BrowserStyleAdjustment[];
	createdAt: string;
	updatedAt: string;
};

export type BrowserAnnotationDraft = {
	id?: string;
	kind: BrowserAnnotationKind;
	body: string;
	target: BrowserAnnotationTarget;
	adjustments: BrowserStyleAdjustment[];
};

export type BrowserAnnotationScreenshot = {
	id: string;
	mimeType: string;
	data: string;
	createdAt: string;
};

export type BrowserAnnotationSession = {
	version: 1;
	page: { url: string; title?: string };
	annotations: BrowserSavedAnnotation[];
	draft?: BrowserAnnotationDraft;
	screenshots: BrowserAnnotationScreenshot[];
};

export type BrowserAnnotationTheme = Partial<{
	background: string;
	foreground: string;
	muted: string;
	mutedForeground: string;
	border: string;
	accent: string;
	accentForeground: string;
	destructive: string;
}>;

export type BrowserAnnotationModeInput = {
	viewId: string;
	enabled: boolean;
	theme?: BrowserAnnotationTheme;
	/** Offer dictation in the comment composer (macOS only). */
	dictation?: boolean;
};
export type BrowserAnnotationPageMode = {
	enabled: boolean;
	session?: BrowserAnnotationSession;
	theme?: BrowserAnnotationTheme;
	dictation?: boolean;
};
export type BrowserAnnotationPageSubmitPayload = { session: BrowserAnnotationSession };
export type BrowserAnnotationSnapshot = { mimeType: string; data: string };
export type BrowserAnnotationSubmitPayload = BrowserAnnotationPageSubmitPayload & {
	viewId: string;
	tabId: string;
	pageKey: string;
	sessionToken: string;
	snapshot?: BrowserAnnotationSnapshot;
};
/** The tab in front: what the annotation toolbar shows. */
export type BrowserAnnotationStatePayload = {
	viewId: string;
	enabled: boolean;
	count: number;
	screenshotCount: number;
	hasDraft: boolean;
};
export type BrowserAnnotationCompleteInput = {
	viewId: string;
	tabId: string;
	pageKey: string;
	sessionToken: string;
	success: boolean;
};
export type BrowserAnnotationDiscardInput = { viewId: string };
export type BrowserAnnotationActionInput = {
	viewId: string;
	action: "capture" | "preview-original" | "restore-preview" | "discard-all" | "submit";
};
export type BrowserAnnotationCancelReason = "escape" | "cancel" | "navigation" | "disabled" | "failed";
export type BrowserAnnotationPageCancelPayload = { reason: BrowserAnnotationCancelReason };
export type BrowserAnnotationCancelPayload = BrowserAnnotationPageCancelPayload & { viewId: string };

export type ParsedBrowserAnnotationItem = {
	number: number;
	kind: BrowserAnnotationKind;
	target: string;
	text: string;
	comment: string;
	changes: string[];
};

export type ParsedBrowserAnnotationMessage = {
	pageTitle: string;
	pageUrl: string;
	items: ParsedBrowserAnnotationItem[];
	screenshotCount: number;
};

const BROWSER_ANNOTATIONS_BLOCK_PATTERN = /^<browser_annotations>\n([\s\S]*?)\n<\/browser_annotations>$/;

const ADJUSTMENT_LABELS: Record<BrowserAdjustmentProperty, string> = {
	textContent: "Text",
	color: "Text color",
	fontFamily: "Font family",
	fontSize: "Font size",
	fontWeight: "Font weight",
	opacity: "Opacity",
	backgroundColor: "Background",
	borderColor: "Border color",
	borderWidth: "Border width",
	borderRadius: "Border radius",
	width: "Width",
	height: "Height",
	aspectRatio: "Aspect ratio",
	margin: "Margin",
	marginTop: "Top margin",
	marginRight: "Right margin",
	marginBottom: "Bottom margin",
	marginLeft: "Left margin",
	padding: "Padding",
	paddingTop: "Top padding",
	paddingRight: "Right padding",
	paddingBottom: "Bottom padding",
	paddingLeft: "Left padding",
	flexDirection: "Layout direction",
	alignItems: "Alignment",
	justifyContent: "Distribution",
	columnGap: "Horizontal gap",
	rowGap: "Vertical gap",
};

export function createBrowserAnnotationSession(url: string, title?: string): BrowserAnnotationSession {
	return { version: 1, page: { url, title }, annotations: [], screenshots: [] };
}

export function formatBrowserAnnotationMessage(
	payload: BrowserAnnotationPageSubmitPayload,
	options?: { screenshotPaths?: string[] },
): string {
	return limitMessage(fullAnnotationMessage(payload, options), MAX_BROWSER_ANNOTATION_MESSAGE_LENGTH);
}

// The daemon limits a message's UTF-8 bytes, not its characters.
export function browserAnnotationMessageFits(payload: BrowserAnnotationPageSubmitPayload): boolean {
	return utf8Length(fullAnnotationMessage(payload)) <= MAX_BROWSER_ANNOTATION_MESSAGE_LENGTH;
}

export function utf8Length(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { bytes += 4; i++; }
		else bytes += 3;
	}
	return bytes;
}

function fullAnnotationMessage(
	payload: BrowserAnnotationPageSubmitPayload,
	options?: { screenshotPaths?: string[] },
): string {
	const { session } = payload;
	const total = session.annotations.length;
	const lines = [
		"<browser_annotations>",
		"Browser feedback",
		`Page: ${compactAnnotationText(session.page.title ?? "", 160) || "Untitled page"}`,
		`URL: ${session.page.url || "(unknown)"}`,
		`Annotations: ${total}`,
		"Task: Address the feedback below according to its wording. Visual adjustments are already previewed in Orchestrator's shared browser and describe the intended result; implement that result in workspace source when available, otherwise use it as visual context.",
	];
	for (const annotation of session.annotations) {
		const context = annotation.target.context;
		lines.push("", `Annotation ${annotation.number} (${annotation.kind}):`);
		lines.push(`Target: ${annotationElementKind(context)}`);
		lines.push(`Selector: ${context.selector}`);
		lines.push(`Dimensions: ${context.size.width}×${context.size.height}`);
		const written = compactAnnotationText(context.selectedText || context.visibleText || "", MAX_BROWSER_ANNOTATION_TEXT_LENGTH);
		if (written) lines.push(`Element text: ${JSON.stringify(written)}`);
		if (context.ariaLabel) lines.push(`Accessible name: ${JSON.stringify(compactAnnotationText(context.ariaLabel, 180))}`);
		const comment = compactAnnotationText(annotation.body, MAX_BROWSER_ANNOTATION_BODY_LENGTH);
		if (comment) lines.push(`Comment: ${comment}`);
		if (annotation.adjustments.length > 0) lines.push("Requested visual changes:");
		for (const adjustment of annotation.adjustments) {
			lines.push(
				`- ${ADJUSTMENT_LABELS[adjustment.property]}: ${JSON.stringify(adjustment.previousValue || "(unset)")} → ${JSON.stringify(adjustment.value)}`,
			);
		}
	}
	const screenshotPaths = options?.screenshotPaths ?? [];
	if (screenshotPaths.length > 0)
		lines.push("", "Reference screenshots:", ...screenshotPaths.map((path) => `- ${path}`));
	lines.push("", "</browser_annotations>");
	return lines.join("\n");
}

/**
 * Parse AO's annotation transport so the transcript can render a concise card
 * instead of exposing selectors and agent-facing handoff instructions.
 */
export function parseBrowserAnnotationMessage(message: string): ParsedBrowserAnnotationMessage | null {
	const match = BROWSER_ANNOTATIONS_BLOCK_PATTERN.exec(message.trim());
	if (!match) return null;

	const lines = (match[1] ?? "").split("\n");
	const pageTitle = valueAfterPrefix(lines, "Page: ") || "Untitled page";
	const pageUrl = valueAfterPrefix(lines, "URL: ");
	const items: ParsedBrowserAnnotationItem[] = [];
	let current: ParsedBrowserAnnotationItem | null = null;
	let readingChanges = false;
	let readingScreenshots = false;
	let screenshotCount = 0;

	for (const line of lines) {
		const heading = /^Annotation (\d+) \((comment|adjustment)\):$/.exec(line);
		if (heading) {
			current = {
				number: Number(heading[1]),
				kind: heading[2] as BrowserAnnotationKind,
				target: "",
				text: "",
				comment: "",
				changes: [],
			};
			items.push(current);
			readingChanges = false;
			readingScreenshots = false;
			continue;
		}
		if (line === "Requested visual changes:") {
			readingChanges = true;
			continue;
		}
		if (line === "Reference screenshots:") {
			current = null;
			readingChanges = false;
			readingScreenshots = true;
			continue;
		}
		if (readingScreenshots && line.startsWith("- ")) {
			screenshotCount += 1;
			continue;
		}
		if (!current) continue;
		if (line.startsWith("Target: ")) current.target = line.slice("Target: ".length).trim();
		else if (line.startsWith("Element text: ")) current.text = quotedField(line.slice("Element text: ".length).trim());
		else if (line.startsWith("Comment: ")) current.comment = line.slice("Comment: ".length).trim();
		else if (readingChanges && line.startsWith("- ")) current.changes.push(line.slice(2).trim());
	}

	return { pageTitle, pageUrl, items, screenshotCount };
}

function valueAfterPrefix(lines: string[], prefix: string): string {
	return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length).trim() ?? "";
}

const ELEMENT_KIND_BY_ROLE: Record<string, string> = {
	button: "Button",
	link: "Link",
	heading: "Heading",
	img: "Image",
	image: "Image",
	textbox: "Field",
	navigation: "Navigation",
};

const ELEMENT_KIND_BY_TAG: Record<string, string> = {
	a: "Link",
	button: "Button",
	img: "Image",
	svg: "Image",
	picture: "Image",
	video: "Video",
	h1: "Heading",
	h2: "Heading",
	h3: "Heading",
	h4: "Heading",
	h5: "Heading",
	h6: "Heading",
	p: "Text",
	span: "Text",
	label: "Label",
	input: "Field",
	textarea: "Field",
	select: "Menu",
	li: "List item",
	ul: "List",
	ol: "List",
	nav: "Navigation",
	header: "Header",
	footer: "Footer",
	code: "Code",
	pre: "Code",
	table: "Table",
	form: "Form",
	blockquote: "Quote",
};

export function annotationElementKind(input: { tag: string; role?: string }): string {
	const role = input.role?.toLowerCase();
	if (role && ELEMENT_KIND_BY_ROLE[role]) return ELEMENT_KIND_BY_ROLE[role];
	return ELEMENT_KIND_BY_TAG[input.tag] ?? "Box";
}

function quotedField(value: string): string {
	if (!value.startsWith('"')) return value;
	try {
		const parsed = JSON.parse(value);
		return typeof parsed === "string" ? parsed : value;
	} catch {
		return value;
	}
}

/** Collapses whitespace and cuts `value` to `maxLength`, marking the cut. */
export function compactAnnotationText(value: string, maxLength: number): string {
	const compact = value.replace(/\s+/g, " ").trim();
	if (compact.length <= maxLength) return compact;
	const suffix = " [truncated]";
	return `${compact.slice(0, Math.max(0, maxLength - suffix.length)).trimEnd()}${suffix}`;
}

function limitMessage(message: string, maxLength: number): string {
	if (message.length <= maxLength) return message;
	const closingTag = "\n</browser_annotations>";
	const suffix = `\n[truncated]${message.endsWith(closingTag) ? closingTag : ""}`;
	const body = message.endsWith(closingTag) ? message.slice(0, -closingTag.length) : message;
	return `${body.slice(0, Math.max(0, maxLength - suffix.length)).trimEnd()}${suffix}`;
}

