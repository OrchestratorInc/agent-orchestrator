import type { Bot, BotSettings } from "../hooks/useBots";
import type { MessageKey } from "../i18n";

/**
 * A bot's role, kept in its settings. Only an orchestrator plans and
 * coordinates sessions across repos; a specialist works one job (its detail);
 * a quick helper runs each message as its own session; "custom" is a role the
 * user described in their own words (its detail).
 */
export type BotRole = NonNullable<BotSettings["role"]>;
export const BOT_ROLES = ["orchestrator", "specialist", "quick", "custom"] as const satisfies readonly BotRole[];

export type BotRoleValue = { role?: BotRole; detail: string };

function isBotRole(value: unknown): value is BotRole {
	return typeof value === "string" && (BOT_ROLES as readonly string[]).includes(value);
}

/** The bot's role and its detail (a specialist's job, or a custom role's words). */
export function botRoleOf(bot: Pick<Bot, "settings">): BotRoleValue {
	const { role, roleDetail } = bot.settings;
	return { role: isBotRole(role) ? role : undefined, detail: roleDetail?.trim() ?? "" };
}

/**
 * The bot's whole settings with this role and detail, for a PATCH: the API
 * replaces settings as a whole, so everything else in them is kept. No role
 * leaves the role unset; the detail is kept only for roles that take one.
 */
export function botSettingsWithRole(bot: Pick<Bot, "settings">, role: BotRole | undefined, detail?: string | null): BotSettings {
	const { role: _role, roleDetail: _detail, ...rest } = bot.settings;
	if (!role) return rest;
	const text = botRoleTakesDetail(role) ? detail?.trim() : "";
	return text ? { ...rest, role, roleDetail: text } : { ...rest, role };
}

/** The roles setup offers by name; "custom" is the "Something else" field. */
export const NAMED_BOT_ROLES = ["orchestrator", "specialist", "quick"] as const satisfies readonly BotRole[];

export const BOT_ROLE_LABEL_KEYS: Record<BotRole, MessageKey> = {
	orchestrator: "bots.role.orchestrator.name",
	specialist: "bots.role.specialist.name",
	quick: "bots.role.quick.name",
	custom: "bots.setup.other",
};

export const BOT_ROLE_HINT_KEYS: Record<(typeof NAMED_BOT_ROLES)[number], MessageKey> = {
	orchestrator: "bots.role.orchestrator.hint",
	specialist: "bots.role.specialist.hint",
	quick: "bots.role.quick.hint",
};

/** The common jobs a specialist is offered. */
export const SPECIALIST_JOB_KEYS: readonly MessageKey[] = ["bots.setup.job.bugs", "bots.setup.job.reviews", "bots.setup.job.tests"];

/** Whether a role takes a written detail: a specialist's job, or a custom role's words. */
export function botRoleTakesDetail(role: BotRole | undefined): boolean {
	return role === "specialist" || role === "custom";
}

/** Only an orchestrator coordinates several repos; every other role works in one. */
export function botRoleWorksInSeveralRepos(role: BotRole | undefined): boolean {
	return role === "orchestrator";
}
