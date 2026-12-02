import type { Bot, BotSettings } from "../hooks/useBots";
import type { MessageKey } from "../i18n";

/**
 * A bot's role, kept in its settings. An orchestrator plans and manages
 * long-running work across repos; "quick" runs short tasks and brings the
 * result back to the chat; "custom" is a role the user described in their own
 * words (its detail). A bot saved before Specialist was dropped reads as
 * custom, with its job as the words, so Specialist never shows.
 */
export type BotRole = "orchestrator" | "quick" | "custom";
export const BOT_ROLES = ["orchestrator", "quick", "custom"] as const satisfies readonly BotRole[];

export type BotRoleValue = { role?: BotRole; detail: string };

function isBotRole(value: unknown): value is BotRole {
	return typeof value === "string" && (BOT_ROLES as readonly string[]).includes(value);
}

/** The bot's role and its detail (a custom role's words). */
export function botRoleOf(bot: Pick<Bot, "settings">): BotRoleValue {
	const { role, roleDetail } = bot.settings;
	const detail = roleDetail?.trim() ?? "";
	if ((role as string | undefined) === "specialist") return detail ? { role: "custom", detail } : { detail: "" };
	if (!isBotRole(role)) return { detail: "" };
	return { role, detail: botRoleTakesDetail(role) ? detail : "" };
}

/**
 * The bot's whole settings with this role and detail, for a PATCH: the API
 * replaces settings as a whole, so everything else in them is kept. No role
 * leaves the role unset; the detail is kept only for a custom role.
 */
export function botSettingsWithRole(bot: Pick<Bot, "settings">, role: BotRole | undefined, detail?: string | null): BotSettings {
	const { role: _role, roleDetail: _detail, ...rest } = bot.settings;
	if (!role) return rest;
	const text = botRoleTakesDetail(role) ? detail?.trim() : "";
	return text ? { ...rest, role, roleDetail: text } : { ...rest, role };
}

/** The roles setup offers by name; "custom" is the "Something else" field. */
export const NAMED_BOT_ROLES = ["orchestrator", "quick"] as const satisfies readonly BotRole[];

/**
 * Each role's label. Role B's name ("Quick tasks") is a working label: its
 * strings are bots.role.quick.name and .hint only, so it changes in one place.
 */
export const BOT_ROLE_LABEL_KEYS: Record<BotRole, MessageKey> = {
	orchestrator: "bots.role.orchestrator.name",
	quick: "bots.role.quick.name",
	custom: "bots.setup.other",
};

export const BOT_ROLE_HINT_KEYS: Record<(typeof NAMED_BOT_ROLES)[number], MessageKey> = {
	orchestrator: "bots.role.orchestrator.hint",
	quick: "bots.role.quick.hint",
};

/** Whether a role takes a written detail: only a custom role's words. */
export function botRoleTakesDetail(role: BotRole | undefined): boolean {
	return role === "custom";
}

/** Only an orchestrator coordinates several repos. */
export function botRoleWorksInSeveralRepos(role: BotRole | undefined): boolean {
	return role === "orchestrator";
}
