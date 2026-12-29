import { useTranslation } from "react-i18next";
import { AlertTriangle, Clock } from "@/components/app-icons";
import { useCloudTerminalNotice } from "../hooks/useCloudTerminalNotice";
import type { WorkspaceSession } from "../types/workspace";
import { NudgeComposerBand } from "./nudges/Nudges";

const TONES = { waiting: "info", warning: "warn", failed: "full" } as const;

/** What Orchestrator Cloud says about the messages sent to a session's agent terminal. */
export function CloudTerminalNotice({ session, shown }: { session: WorkspaceSession; shown: boolean }) {
	const { t } = useTranslation();
	const { notice, dismiss } = useCloudTerminalNotice(session);
	if (!notice || !shown) return null;
	return (
		<NudgeComposerBand
			key={notice.sequence}
			placement="terminal"
			tone={TONES[notice.kind]}
			icon={notice.kind === "waiting" ? <Clock /> : <AlertTriangle />}
			message={notice.message}
			onDismiss={dismiss}
			dismissLabel={t("common.close")}
		/>
	);
}
