/**
 * Whether the page in the center panel draws its own top bar. New chat (and
 * Home, which is New chat) does not, so its panel reclaims the band above it;
 * an orchestrator that is still starting shows its chat, which does.
 */
export function pageHasTopbar({
	isNewChatRoute,
	startingOrchestrator,
}: {
	isNewChatRoute: boolean;
	startingOrchestrator: boolean;
}): boolean {
	return !isNewChatRoute || startingOrchestrator;
}
