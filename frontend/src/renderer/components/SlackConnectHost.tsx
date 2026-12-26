import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SlackReturn } from "../../shared/deep-links";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudGate } from "../hooks/useCloudGate";
import { aoBridge } from "../lib/bridge";
import { useCloudSession } from "../lib/cloud-session";
import { slackConnectionQueryKey, slackErrorMessage, takeSlackAttempt } from "../lib/slack-connect";
import { useUiStore } from "../stores/ui-store";

/**
 * Finishes connecting Slack when its page returns to the app (ao-app://slack).
 * Any web page can open that link, so it does nothing unless this account
 * started the attempt it names here, and it finishes in that attempt's organization.
 */
export function SlackConnectHost() {
	const { t } = useTranslation();
	const { client, ready, loading, baseUrl, userId } = useCloudCp();
	const { loading: gateLoading } = useCloudGate();
	const { status } = useCloudSession();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [answer, setAnswer] = useState<SlackReturn | null>(null);

	useEffect(() => {
		const take = () => void aoBridge.cloud.takePendingSlackReturn().then((next) => { if (next) setAnswer(next); });
		const stop = aoBridge.cloud.onSlackReturn(take);
		take();
		return stop;
	}, []);

	const settled = !gateLoading && !loading && status !== "loading";
	useEffect(() => {
		if (!answer || !settled) return;
		setAnswer(null);
		const failed = (body: string) => showGlobalToast(t("settings.slack.connectFailed"), body, "error");
		if (!ready) {
			failed(t("settings.slack.signInFirst"));
			return;
		}
		const attempt = takeSlackAttempt(answer.state);
		if (!attempt || attempt.userId !== userId || attempt.baseUrl !== baseUrl) {
			failed(t("settings.slack.notStartedHere"));
			return;
		}
		if ("error" in answer) {
			failed(t(answer.error === "access_denied" ? "settings.slack.canceled" : "settings.slack.slackRefused"));
			return;
		}
		void client.connectSlack(attempt.orgId, { state: answer.state, code: answer.code }).then((response) => {
			queryClient.setQueryData(slackConnectionQueryKey(attempt), response);
			showGlobalToast(t("settings.slack.connectedToast", { team: response.connection?.teamName ?? "Slack" }), undefined, "success");
		}, (error: unknown) => failed(slackErrorMessage(error, t, t("settings.slack.tryAgain"))));
	}, [answer, settled, ready, client, baseUrl, userId, queryClient, showGlobalToast, t]);

	return null;
}
