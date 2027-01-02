import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { DictationTicket } from "../../../../../packages/cloud-client/src/types";
import type { CloudCpClient } from "../../lib/cloud-cp";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { dictationClient } from "../../lib/dictation-client";
import {
	acceptCloudDictation,
	cloudDictationAccepted,
	dictationForcedLanguage,
	setDictationSource,
	useDictationSource,
} from "../../lib/dictation-preferences";
import { ConfirmDialog } from "../ConfirmDialog";

const NOTICE_VERSION = "1";
/** How often to look at the ticket kept ready. */
export const PREPARE_DICTATION_EVERY_MS = 5 * 60_000;
/** A kept ticket is renewed when it would not last until the look after next. */
const RENEW_BEFORE_MS = PREPARE_DICTATION_EVERY_MS + 60_000;
/** What a kept ticket must have left to start a recording with. */
const START_BEFORE_MS = 10_000;

export type CloudDictationSession = {
	client: CloudCpClient;
	baseUrl: string;
	orgId: string;
	sessionId: string;
	userId: string;
};

type Prompt = { title: string; description: string; confirmLabel: string; onConfirm: () => void };

export function useCloudDictation(session: CloudDictationSession | undefined): {
	offered: boolean;
	on: boolean;
	/** Gets the next recording's ticket ahead of the press, once the user has agreed to Cloud dictation. */
	prepare: () => void;
	requestStart: (onStart: (afterConsent: boolean) => void) => Promise<void>;
	start: () => Promise<void>;
	dialog: ReactNode;
} {
	const { t } = useTranslation();
	const chosen = useDictationSource();
	const [prompt, setPrompt] = useState<Prompt | null>(null);
	const checking = useRef(false);
	const sessionKey = session ? `${session.userId}:${session.orgId}:${session.sessionId}` : "";
	/** The microphone press being checked. Another session or recorder, or leaving the app, withdraws it. */
	const attempt = useRef(0);
	useLayoutEffect(() => {
		setPrompt(null);
		checking.current = false;
		return () => {
			attempt.current += 1;
		};
	}, [sessionKey, chosen]);

	const kept = useRef<{ key: string; until: number; ticket: DictationTicket } | null>(null);
	const preparing = useRef(false);
	const ticketKey = () => `${sessionKey}:${dictationForcedLanguage() ?? ""}`;
	const keptFor = (ms: number) => kept.current?.key === ticketKey() && kept.current.until - Date.now() > ms;
	const requestTicket = async ({ client, orgId, sessionId }: CloudDictationSession, direct: boolean) => {
		const language = dictationForcedLanguage();
		return client.createDictationTicket(orgId, sessionId, {
			consentVersion: NOTICE_VERSION,
			...(language ? { language } : {}),
			...(direct ? { direct } : {}),
		});
	};
	const prepareNow = () => {
		if (!session || chosen !== "cloud" || document.hidden || preparing.current) return;
		if (!cloudDictationAccepted(session.userId, NOTICE_VERSION) || keptFor(RENEW_BEFORE_MS)) return;
		preparing.current = true;
		const key = ticketKey();
		const asked = Date.now();
		void requestTicket(session, true)
			.then((ticket) => {
				kept.current = { key, until: asked + ticket.expiresIn * 1000, ticket };
			})
			// Pressing the microphone asks again and explains.
			.catch(() => {})
			.finally(() => {
				preparing.current = false;
			});
	};
	const latestPrepare = useRef(prepareNow);
	latestPrepare.current = prepareNow;
	// oxlint-disable-next-line react-hooks/exhaustive-deps -- a new identity has callers prepare again: another session or recorder needs its own ticket
	const prepare = useCallback(() => latestPrepare.current(), [sessionKey, chosen]);

	const refuse = (description: string) =>
		setPrompt({
			title: t("dictation.cloudUnavailableTitle"),
			description,
			confirmLabel: t("dictation.useOnDevice"),
			onConfirm: () => {
				setDictationSource("device");
				setPrompt(null);
			},
		});

	const requestStart = async (onStart: (afterConsent: boolean) => void) => {
		if (!session || checking.current || prompt) return;
		// The ticket kept ready already passed every check below.
		if (cloudDictationAccepted(session.userId, NOTICE_VERSION) && keptFor(START_BEFORE_MS)) {
			onStart(false);
			return;
		}
		checking.current = true;
		const mine = ++attempt.current;
		const current = () => attempt.current === mine;
		const leave = () => {
			if (!current()) return;
			attempt.current += 1;
			checking.current = false;
		};
		window.addEventListener("blur", leave);
		try {
			const status = await session.client.getDictationStatus(session.orgId);
			if (!current()) return;
			if (!status.available || status.consentVersion !== NOTICE_VERSION) {
				refuse(
					status.unavailableReason === "limit_reached"
						? t("dictation.cloudLimitReached")
						: status.unavailableReason === "plan_required"
							? t("dictation.cloudPlanRequired")
							: t("dictation.cloudUnavailable"),
				);
				return;
			}
			if (cloudDictationAccepted(session.userId, NOTICE_VERSION)) {
				onStart(false);
				return;
			}
			setPrompt({
				title: t("dictation.cloudConsentTitle"),
				description: t("dictation.cloudConsentBody", { provider: status.provider }),
				confirmLabel: t("dictation.cloudConsentConfirm"),
				onConfirm: () => {
					acceptCloudDictation(session.userId, NOTICE_VERSION);
					setPrompt(null);
					onStart(true);
				},
			});
		} catch {
			if (current()) refuse(t("dictation.cloudUnavailable"));
		} finally {
			window.removeEventListener("blur", leave);
			if (current()) checking.current = false;
		}
	};

	const start = async () => {
		if (!session) return;
		if (!cloudDictationAccepted(session.userId, NOTICE_VERSION)) throw new AoError("DICTATION_CONSENT_REQUIRED", t("dictation.cloudConsentNeeded"));
		await dictationClient.start(async () => {
			const address = (ticket: string) => {
				const url = new URL(`${session.baseUrl.replace(/\/+$/, "")}/api/cloud/v1/dictation`);
				url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
				url.searchParams.set("ticket", ticket);
				return url;
			};
			const relay = async () => address((await requestTicket(session, false)).ticket);
			const ready = keptFor(START_BEFORE_MS) ? kept.current?.ticket : undefined;
			kept.current = null;
			const { ticket, maxDurationSeconds, direct } = ready ?? (await requestTicket(session, true));
			if (!direct) return { url: address(ticket), maxDurationSeconds };
			if (direct.protocol !== "elevenlabs") return { url: await relay(), maxDurationSeconds };
			return { url: address(ticket), maxDurationSeconds, direct: { url: direct.url, relay } };
		});
	};

	return {
		offered: Boolean(session),
		on: Boolean(session) && chosen === "cloud",
		prepare,
		requestStart,
		start,
		dialog: (
			<ConfirmDialog
				open={prompt !== null}
				title={prompt?.title ?? ""}
				description={prompt?.description ?? ""}
				confirmLabel={prompt?.confirmLabel ?? ""}
				onConfirm={() => prompt?.onConfirm()}
				onOpenChange={(open) => {
					if (!open) setPrompt(null);
				}}
			/>
		),
	};
}
