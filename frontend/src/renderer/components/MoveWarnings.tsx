import { useTranslation } from "react-i18next";
import { agentLabel } from "../lib/agent-options";
import type { MoveWarning } from "../lib/move-session";

/** What a move left behind that the dialog had said would move, with Cloud's reason. */
export function MoveWarnings({ warnings }: { warnings?: MoveWarning[] }) {
	const { t } = useTranslation();
	if (!warnings?.length) return null;
	return (
		<ul role="alert" className="space-y-1 text-sm text-warning">
			{warnings.map((warning) => (
				<li key={warning.kind}>
					{warning.kind === "images"
						? t("move.warnImages")
						: warning.kind === "interface"
							? t("move.warnInterface", { agent: agentLabel(warning.reason) })
							: t(warning.kind === "transcript" ? "move.warnTranscript" : "move.warnSidecar", { reason: warning.reason })}
				</li>
			))}
		</ul>
	);
}
