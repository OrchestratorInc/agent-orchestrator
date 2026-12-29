// The person's side of lending this computer's screen to Cloud sessions: the
// cards, as native dialogs (a web page or the agent can't draw or click
// them, and they show even when Orchestrator is hidden), and the menu-bar
// item. Deny is the default button and Escape answers it.
import type { MessageBoxOptions } from "electron";
import type { AppLocale } from "../shared/ui-locale";
import { STEP_BUDGET, type GrantChoice, type LendCard } from "./cloud-lend";
import { trayCatalogs, type TrayMessageKey } from "./tray-catalog.generated";

type Key = Extract<TrayMessageKey, `cloudLend.${string}`>;

export function cloudLendText(locale: AppLocale) {
	const catalog = trayCatalogs[locale] ?? trayCatalogs.en;
	return (key: Key, vars: Record<string, string | number> = {}) =>
		(catalog[key] ?? trayCatalogs.en[key]).replace(/\{\{(\w+)\}\}/g, (match, name: string) => String(vars[name] ?? match));
}

const clip = (text: string, limit = 300) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

/** The dialog for a card, and how to read its answer. */
export function cardDialog(card: LendCard, locale: AppLocale): { options: MessageBoxOptions; answer(response: number): GrantChoice | boolean } {
	const t = cloudLendText(locale);
	const session = clip(card.session.title || card.session.id, 80);
	const does = "step" in card ? t(card.step.key, card.step.vars) : "";
	const step = "step" in card ? clip(card.app ? t("cloudLend.stepInApp", { step: does, app: card.app }) : does) : "";
	const warning = "sensitive" in card && card.sensitive ? `\n\n⚠ ${t("cloudLend.sensitive", { app: card.app })}` : "";
	const yesNo = (message: string, detail: string): ReturnType<typeof cardDialog> => ({
		options: { type: "question", message, detail, buttons: [t("cloudLend.allow"), t("cloudLend.deny")], defaultId: 1, cancelId: 1, noLink: true },
		answer: (response) => response === 0,
	});
	switch (card.kind) {
		case "grant": {
			const choices: GrantChoice[] = ["once", "minutes", "task", "deny"];
			return {
				options: {
					type: "question",
					message: t("cloudLend.grantTitle", { session }),
					detail: t("cloudLend.grantDetail", { task: clip(card.task || "—"), why: clip(card.why), step, budget: STEP_BUDGET }) + warning,
					buttons: [t("cloudLend.once"), t("cloudLend.minutes"), t("cloudLend.task"), t("cloudLend.deny")],
					defaultId: 3,
					cancelId: 3,
					noLink: true,
				},
				answer: (response) => choices[response] ?? "deny",
			};
		}
		case "add-app":
			return yesNo(t("cloudLend.addAppTitle", { session, app: card.app }), t("cloudLend.addAppDetail", { why: clip(card.why), step }) + warning);
		case "budget":
			return yesNo(t("cloudLend.budgetTitle", { session, used: card.used }), t("cloudLend.budgetDetail", { budget: STEP_BUDGET }));
		case "sign-in":
			return {
				options: {
					type: "question",
					message: t("cloudLend.signInTitle", { session, app: card.app }),
					detail: t("cloudLend.signInDetail", { why: clip(card.why) }),
					buttons: [t("cloudLend.signInDone"), t("cloudLend.signInCancel")],
					defaultId: 1,
					cancelId: 1,
					noLink: true,
				},
				answer: (response) => response === 0,
			};
		case "confirm":
			return yesNo(
				t("cloudLend.confirmTitle", { session }),
				t(
					card.reason === "submit" ? "cloudLend.confirmSubmit" : card.reason === "button" ? "cloudLend.confirmButton" : card.reason === "point" ? "cloudLend.confirmPoint" : "cloudLend.confirmBlob",
					{ step, why: clip(card.why), label: clip(card.label ?? "", 80) },
				),
			);
	}
}

/** Shows a card; an abort (Stop, row off, connection lost) closes it as Deny. */
export async function showCard(
	card: LendCard,
	signal: AbortSignal,
	locale: AppLocale,
	showMessageBox: (options: MessageBoxOptions) => Promise<{ response: number }>,
): Promise<GrantChoice | boolean> {
	const { options, answer } = cardDialog(card, locale);
	if (signal.aborted) return answer(options.cancelId ?? 0);
	const { response } = await showMessageBox({ ...options, signal });
	return answer(signal.aborted ? (options.cancelId ?? 0) : response);
}
