import type { MessageKey } from "../i18n";
import { type BotCharacter, type BotColor, botTones } from "../../../../packages/shared/orchestrator/bot-look";

// A bot's look (palette colour and band character) is shared with the phone.
export {
	BOT_CHARACTERS,
	BOT_COLORS,
	BOT_DUOS,
	BOT_JELLIES,
	type BotCharacter,
	type BotColor,
	type BotLook,
	type BotPaint,
	botLookToken,
	botTones,
	DEFAULT_BOT_CHARACTER,
	isBotCharacter,
	isBotColor,
	nextBotColor,
	parseBotLook,
} from "../../../../packages/shared/orchestrator/bot-look";

/** The CSS colour for a bot's look token: its body's. A colour this app does not know falls back to the foreground. */
export function botColorVar(token: string): string {
	const tones = botTones(token);
	return tones ? `var(--account-color-${tones.body})` : "var(--foreground)";
}

/** The CSS colour a two-tone look's body blends into; the body's own for a solid look. */
export function botAccentVar(token: string): string {
	const tones = botTones(token);
	return tones ? `var(--account-color-${tones.accent})` : "var(--foreground)";
}

/** The person's bubble colour in a bot's chat; undefined for a colour the app doesn't know, which keeps the default bubble. */
export function botBubbleColorVar(token: string): string | undefined {
	const tones = botTones(token);
	return tones ? `var(--account-color-${tones.body})` : undefined;
}

/** i18n keys for each colour's name (shared with the account colour picker). */
export const BOT_COLOR_LABEL_KEYS: Record<BotColor, MessageKey> = {
	red: "settings.agentAccounts.color.red",
	orange: "settings.agentAccounts.color.orange",
	amber: "settings.agentAccounts.color.amber",
	lime: "bots.color.lime",
	green: "settings.agentAccounts.color.green",
	teal: "settings.agentAccounts.color.teal",
	blue: "settings.agentAccounts.color.blue",
	violet: "settings.agentAccounts.color.violet",
	pink: "settings.agentAccounts.color.pink",
};

/** i18n keys for each character's name. The character is only a look: what the bot does is its role. */
export const BOT_CHARACTER_LABEL_KEYS: Record<BotCharacter, { name: MessageKey }> = {
	conductor: { name: "bots.character.conductor.name" },
	drummer: { name: "bots.character.drummer.name" },
	trumpeter: { name: "bots.character.trumpeter.name" },
	listener: { name: "bots.character.listener.name" },
	arranger: { name: "bots.character.arranger.name" },
	singer: { name: "bots.character.singer.name" },
	pianist: { name: "bots.character.pianist.name" },
	guitarist: { name: "bots.character.guitarist.name" },
	tuner: { name: "bots.character.tuner.name" },
	crash: { name: "bots.character.crash.name" },
};
