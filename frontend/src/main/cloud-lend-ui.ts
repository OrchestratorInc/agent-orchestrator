// The person's side of lending this computer's screen to Cloud sessions: the
// cards, as native dialogs (a web page or the agent can't draw or click
// them, and they show even when Orchestrator is hidden), and the menu-bar
// item. Deny is the default button and Escape answers it.
import type { MessageBoxOptions } from "electron";
import { visibleText } from "../../../packages/shared/cloud/visible-text";
import type { AppLocale } from "../shared/ui-locale";
import { STEP_BUDGET, type GrantChoice, type LendCard, type LendStep } from "./cloud-lend";
import { trayCatalogs, type TrayMessageKey } from "./tray-catalog.generated";

type Key = Extract<TrayMessageKey, `cloudLend.${string}`>;

export function cloudLendText(locale: AppLocale) {
	const catalog = trayCatalogs[locale] ?? trayCatalogs.en;
	return (key: Key, vars: Record<string, string | number> = {}) =>
		(catalog[key] ?? trayCatalogs.en[key]).replace(/\{\{(\w+)\}\}/g, (match, name: string) => visibleText(String(vars[name] ?? match)));
}

const clip = (text: string, limit = 300) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

/** The dialog for a card, and how to read its answer. */
export function cardDialog(card: LendCard, locale: AppLocale): { options: MessageBoxOptions; answer(response: number): GrantChoice | boolean } {
	const t = cloudLendText(locale);
	const session = clip(card.session.title || card.session.id, 80);
	const does = (step: LendStep) => t(step.key, step.vars);
	const step = "step" in card
		? [card.app ? t("cloudLend.stepInApp", { step: does(card.step), app: clip(card.app, 80) }) : does(card.step), ...(card.step.parts ?? []).map((part) => `• ${does(part)}`)].join("\n")
		: "";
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
	const closed = new Promise<{ response: number }>((resolve) => {
		signal.addEventListener("abort", () => resolve({ response: options.cancelId ?? 0 }), { once: true });
	});
	const { response } = await Promise.race([showMessageBox({ ...options, signal }), closed]);
	return answer(signal.aborted ? (options.cancelId ?? 0) : response);
}

/**
 * Shows a box in a small window of its own. On macOS a box without a window
 * blocks the whole main process and can't be closed from code, so Stop and the
 * end of the turn would wait for the person's answer.
 */
export async function showBoxInWindow<Window extends { destroy(): void }>(
	options: MessageBoxOptions,
	open: () => Window,
	show: (window: Window, options: MessageBoxOptions) => Promise<{ response: number }>,
): Promise<{ response: number }> {
	const window = open();
	const close = () => window.destroy();
	options.signal?.addEventListener("abort", close, { once: true });
	try {
		return await show(window, options);
	} finally {
		options.signal?.removeEventListener("abort", close);
		if (!options.signal?.aborted) close();
	}
}
