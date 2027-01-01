import type { TFunction } from "i18next";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { CloudCpSlackAuthorization, CloudCpSlackBotPlace, CloudCpSlackConnection, CloudCpSlackConnectionResponse } from "./cloud-cp";
import { CloudCpError } from "./cloud-cp";
import { describeCloudError } from "./cloud-error-copy";

/** Who started connecting Slack, and for which organization. */
export type SlackAttempt = { orgId: string; userId: string; baseUrl: string };

type StoredAttempt = SlackAttempt & { state: string; expiresAt: string };

// In local storage because Slack's answer can open a new window.
const STORAGE_KEY = "ao-slack-connect";
const MAX_ATTEMPTS = 5;

function readAttempts(): StoredAttempt[] {
	try {
		const stored: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
		if (!Array.isArray(stored)) return [];
		return (stored as Partial<StoredAttempt>[]).filter((attempt): attempt is StoredAttempt =>
			[attempt?.state, attempt?.orgId, attempt?.userId, attempt?.baseUrl].every((value) => typeof value === "string" && value !== "") &&
			Date.parse(attempt.expiresAt ?? "") > Date.now());
	} catch {
		return [];
	}
}

/** Notes an attempt and returns Slack's page to open for it. */
export function startSlackAttempt(authorization: CloudCpSlackAuthorization, attempt: SlackAttempt): string {
	const page = new URL(authorization.authorizeUrl);
	const state = page.searchParams.get("state");
	if (page.protocol !== "https:" || page.hostname !== "slack.com" || !state) {
		throw new AoError("SLACK_AUTHORIZE_URL_INVALID", "Orchestrator Cloud sent an unexpected Slack address.");
	}
	const attempts = [...readAttempts(), { ...attempt, state, expiresAt: authorization.expiresAt }].slice(-MAX_ATTEMPTS);
	window.localStorage.setItem(STORAGE_KEY, JSON.stringify(attempts));
	return page.toString();
}

/** The attempt Slack answered, once. Undefined when this app did not start it, or it expired. */
export function takeSlackAttempt(state: string): SlackAttempt | undefined {
	const attempts = readAttempts();
	window.localStorage.setItem(STORAGE_KEY, JSON.stringify(attempts.filter((attempt) => attempt.state !== state)));
	return attempts.find((attempt) => attempt.state === state);
}

export const slackConnectionQueryKey = ({ baseUrl, userId, orgId }: SlackAttempt) => ["cloud-slack-connection", baseUrl, userId, orgId] as const;

export const slackBotsQueryKey = ({ baseUrl, userId, orgId }: SlackAttempt) => ["cloud-slack-bots", baseUrl, userId, orgId] as const;

/** Every workspace the person connected. An older control plane knows only one. */
export const slackConnectionsOf = (known: CloudCpSlackConnectionResponse | undefined): CloudCpSlackConnection[] =>
	known?.connections ?? (known?.connection ? [known.connection] : []);

/** What is known once a workspace was connected (made) or disconnected, keeping the others. */
export function withSlackConnection(known: CloudCpSlackConnectionResponse, teamId: string, made: CloudCpSlackConnection | null): CloudCpSlackConnectionResponse {
	if (!known.connections) return { connection: made };
	const at = known.connections.findIndex((one) => one.teamId === teamId);
	const connections = known.connections.filter((one) => one.teamId !== teamId);
	if (made) connections.splice(at < 0 ? connections.length : at, 0, made);
	return { ...known, connection: connections[0] ?? null, connections };
}

/** Slack's page for a bot, which opens the person's direct messages with it. */
export const slackBotPage = (appId: string, teamId: string) => `https://slack.com/app_redirect?${new URLSearchParams({ app: appId, team: teamId })}`;

/** What went wrong, in the control plane's own words where it explains Slack's refusal. */
export function slackErrorMessage(error: unknown, t: TFunction, fallback: string): string {
	if (error instanceof CloudCpError && (error.code?.startsWith("SLACK_") || error.code === "COMPUTER_OFFLINE") && error.message) return error.message;
	return error instanceof CloudCpError ? describeCloudError(error, t, fallback).summary : fallback;
}

/** Slack itself would not delete the bot's app, so forgetting the bot is all that is left. */
export function slackKeepsApp(error: unknown): boolean {
	return error instanceof CloudCpError && (error.code === "SLACK_REFUSED" || error.code === "SLACK_RECONNECT");
}

const DISMISSED_KEY = "ao-slack-invite-dismissed";
const MAX_DISMISSED = 200;

const inviteKey = ({ baseUrl, userId }: SlackAttempt, { hostId, projectId }: CloudCpSlackBotPlace) => JSON.stringify([baseUrl, userId, hostId ?? "", projectId]);

function dismissedInvites(): string[] {
	try {
		const stored: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? "[]");
		return Array.isArray(stored) ? stored.filter((key): key is string => typeof key === "string") : [];
	} catch {
		return [];
	}
}

/** Whether the person said "Not now" to Slack in this orchestrator's chat. */
export const slackInviteDismissed = (scope: SlackAttempt, place: CloudCpSlackBotPlace) => dismissedInvites().includes(inviteKey(scope, place));

export function dismissSlackInvite(scope: SlackAttempt, place: CloudCpSlackBotPlace) {
	const key = inviteKey(scope, place);
	window.localStorage.setItem(DISMISSED_KEY, JSON.stringify([...dismissedInvites().filter((one) => one !== key), key].slice(-MAX_DISMISSED)));
}
