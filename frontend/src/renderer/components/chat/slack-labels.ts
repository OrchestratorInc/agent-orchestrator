import type { TFunction } from "i18next";

/** Says where in Slack a message was written, from slackPlaceOf. */
export function slackPlaceLabel(t: TFunction, place: string): string {
	if (place === "me") return t("chat.slack.fromDirect");
	return place ? t("chat.slack.fromChannel", { channel: place }) : t("chat.slack.fromSomeChannel");
}

/** Says where in Slack a question was answered. */
export function slackAnswerLabel(t: TFunction, place: string): string {
	if (place === "me") return t("chat.slack.answeredDirect");
	return place ? t("chat.slack.answeredChannel", { channel: place }) : t("chat.slack.answeredSomeChannel");
}
