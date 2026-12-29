import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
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
	requestStart: (onStart: (afterConsent: boolean) => void) => Promise<void>;
	start: () => Promise<void>;
	dialog: ReactNode;
} {
	const { t } = useTranslation();
	const chosen = useDictationSource();
	const [prompt, setPrompt] = useState<Prompt | null>(null);
	const checking = useRef(false);
	const sessionKey = session ? `${session.userId}:${session.orgId}:${session.sessionId}` : "";
	const keyRef = useRef(sessionKey);
	useLayoutEffect(() => {
		keyRef.current = sessionKey;
		setPrompt(null);
		checking.current = false;
		return () => {
			keyRef.current = "";
		};
	}, [sessionKey]);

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
		checking.current = true;
		try {
			const status = await session.client.getDictationStatus(session.orgId);
			if (keyRef.current !== sessionKey) return;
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
			if (keyRef.current === sessionKey) refuse(t("dictation.cloudUnavailable"));
		} finally {
			if (keyRef.current === sessionKey) checking.current = false;
		}
	};

	const start = async () => {
		if (!session) return;
		if (!cloudDictationAccepted(session.userId, NOTICE_VERSION)) throw new AoError("DICTATION_CONSENT_REQUIRED", t("dictation.cloudConsentNeeded"));
		await dictationClient.start(async () => {
			const language = dictationForcedLanguage();
			const { ticket, maxDurationSeconds } = await session.client.createDictationTicket(session.orgId, session.sessionId, {
				consentVersion: NOTICE_VERSION,
				...(language ? { language } : {}),
			});
			const url = new URL(`${session.baseUrl.replace(/\/+$/, "")}/api/cloud/v1/dictation`);
			url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
			url.searchParams.set("ticket", ticket);
			return { url, maxDurationSeconds };
		});
	};

	return {
		offered: Boolean(session),
		on: Boolean(session) && chosen === "cloud",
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
