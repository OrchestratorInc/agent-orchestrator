// A closed-list label for what kind of uncaught renderer error a window error
// or unhandled rejection was. Their text is scrubbed before it reaches Sentry
// (it can name private values), which left the top renderer issue as an
// anonymous "Renderer Error in unknown (WINDOW_ERROR)". The label is chosen from
// the message's fixed browser wording and never carries the message itself.

export const RENDERER_ERROR_CLASSES = [
	"null_property",
	"not_a_function",
	"not_defined",
	"chunk_load",
	"network",
	"stack_overflow",
	"out_of_memory",
	"json_parse",
	"dom_exception",
	"no_error_object",
	"other",
] as const;
export type RendererErrorClass = (typeof RENDERER_ERROR_CLASSES)[number];

const CLASSES: ReadonlySet<string> = new Set(RENDERER_ERROR_CLASSES);

const PATTERNS: readonly (readonly [RendererErrorClass, RegExp])[] = [
	["null_property", /cannot (?:read|set) propert(?:y|ies) of (?:undefined|null)|(?:null|undefined) is not an object|cannot destructure property/i],
	["not_a_function", /is not a function|is not iterable|is not a constructor/i],
	["not_defined", /is not defined|before initialization/i],
	["chunk_load", /dynamically imported module|loading (?:css )?chunk|importing a module script failed|failed to load module script/i],
	["network", /failed to fetch|networkerror|load failed|network request failed/i],
	["stack_overflow", /maximum call stack/i],
	["out_of_memory", /out of memory|array buffer allocation failed|invalid (?:array|string) length/i],
	["json_parse", /unexpected token|is not valid json|json\.parse|unexpected end of json/i],
	["dom_exception", /failed to execute '[^']{1,64}' on '[^']{1,64}'|\bNotFoundError\b|\bInvalidStateError\b|\bHierarchyRequestError\b/i],
];

/**
 * The class of an uncaught renderer error from its message. A window error that
 * carried no error object (only text) and matches nothing is `no_error_object`,
 * which tells apart a thrown value from a browser-raised event.
 */
export function rendererErrorClass(message: unknown, hadErrorObject: boolean): RendererErrorClass {
	if (typeof message === "string" && message.length <= 4096) {
		for (const [name, pattern] of PATTERNS) if (pattern.test(message)) return name;
	}
	return hadErrorObject ? "other" : "no_error_object";
}

/** A listed class, or undefined for anything else, so only the closed list reaches Sentry. */
export function safeRendererErrorClass(value: unknown): RendererErrorClass | undefined {
	return typeof value === "string" && CLASSES.has(value) ? value as RendererErrorClass : undefined;
}
