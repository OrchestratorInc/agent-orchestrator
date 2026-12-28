export function retryDetail(title: string, message: string | undefined, action: string | undefined) {
	if (!message || (action !== "Try again" && action !== "Retry" && action !== "Retrying…")) return message;
	const detail = message.trim().replace(/(^|[.!?]\s+)(?:please )?(?:try again|retry)\.?$/i, "$1").trim();
	const text = detail.replace(/\.$/, "");
	return !text || text === title || text === "Something went wrong" ? undefined : detail;
}
