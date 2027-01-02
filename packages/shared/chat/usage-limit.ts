// The quota refusals the daemon and AO Cloud recognise
// (backend/pkg/usagelimit/usagelimit.go). Keep the two lists in step.
const USAGE_LIMIT_PREFIXES = [
	"You've hit your",
	"You've reached your",
	"You're out of usage credits",
	"Your org is out of usage · add funds to continue",
	"Your org is out of usage · contact your admin",
	"Your seat type doesn't include usage credits",
	"Your seat type doesn't include usage",
	"Your usage allocation has been disabled by your admin",
	"Your group's usage limit is set to $0",
	"Fable 5 requires usage credits",
	"You're out of extra usage",
	"Your seat type doesn't include extra usage",
	"You have exhausted your quota",
	"You have exhausted your capacity on this model",
	"Your organization's prepaid balance is insufficient",
	"You have hit your ChatGPT usage limit",
];
const USAGE_LIMIT_MESSAGE = /^(?:usage limit (?:reached|exceeded)\b|(?:session|5-hour|weekly|daily)(?:\s+third-party)? usage limit (?:reached|exceeded)\b|the Claude account has no available quota\b)/i;

/**
 * The provider's quota refusal, when a turn failed on one.
 *
 * A local daemon recognises these itself and marks the turn. A cloud session's
 * turn arrives with only its error, often the transport's whole failure
 * (`ACP prompt: {"message":"Internal error: You've hit your…"}: stderr`), so the
 * sentence is read out of the JSON-RPC error (its message, or the details an
 * error with only the generic "Internal error" carries) before matching. Only
 * known refusals match, never a message that merely mentions a limit.
 */
export function usageLimitSentence(error: string): string | undefined {
	const raw = error.trim();
	for (const candidate of [stripErrorWrapper(raw), jsonRpcString(raw, "message"), jsonRpcString(raw, "details"), jsonRpcString(raw, "error")]) {
		const sentence = candidate?.trim();
		if (!sentence) continue;
		const plain = sentence.replace(/’/g, "'");
		if (USAGE_LIMIT_MESSAGE.test(plain) || USAGE_LIMIT_PREFIXES.some((prefix) => plain.startsWith(prefix))) return sentence;
	}
	return undefined;
}

/** Whether two provider sentences say the same thing, ignoring quotes and spacing. */
export function sameSentence(a: string, b: string): boolean {
	const norm = (value: string) => value.replace(/’/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
	return Boolean(a) && norm(a) === norm(b);
}

function stripErrorWrapper(value: string): string {
	return value.trim().replace(/^(?:internal error:\s*|provider request failed:\s*|codex turn (?:failed|interrupted):\s*|rpc error:\s*code\s*=\s*\w+\s+desc\s*=\s*)+/i, "");
}

// The first `field` string in the text, less the "Internal error: " a JSON-RPC
// -32603 answer puts ahead of the provider's own words. An agent that threw
// gets only "Internal error", with its words in data.details.
function jsonRpcString(raw: string, field: "message" | "details" | "error"): string | undefined {
	const match = new RegExp(String.raw`"${field}"\s*:\s*("(?:\\.|[^"\\])*")`).exec(raw);
	if (!match?.[1]) return undefined;
	try {
		const value = JSON.parse(match[1]) as unknown;
		return typeof value === "string" ? stripErrorWrapper(value) : undefined;
	} catch {
		return undefined;
	}
}
