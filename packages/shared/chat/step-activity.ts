/**
 * The part of a conversation activity that naming a step reads.
 *
 * Desktop and mobile each keep their own full activity type; both satisfy this
 * one structurally, so the step and run wording can live here once and read the
 * same on every surface.
 */
export type StepActivityDetail = {
	command?: string;
	rawCommand?: string;
	/** Codex records a web search as a command carrying only its query. */
	query?: string;
	output?: unknown;
	outputTruncated?: boolean;
	exitCode?: number;
	/** ACP's own category for a built-in tool: read, search, fetch, execute, edit… */
	toolKind?: string;
	/** ACP keeps a tool call's arguments here; Codex and Hermes send `arguments`. */
	input?: unknown;
	arguments?: unknown;
	toolName?: string;
	providerToolName?: string;
	server?: string;
	namespace?: string;
	result?: unknown;
	content?: unknown;
	error?: string;
	success?: boolean;
	parentProviderItemId?: string;
	files?: unknown;
};

export type StepActivity = {
	activityKind: string;
	status: string;
	summary: string;
	detail?: StepActivityDetail;
};
