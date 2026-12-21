import { useTranslation } from "react-i18next";
import { useOpenSessionArtifacts } from "../hooks/useEditorHandoff";
import { agentLabel } from "../lib/agent-options";
import type { MoveWarning } from "../lib/move-session";
import { fileManagerName } from "./ArtifactActionsMenu";
import { formatBytes } from "./ReadOnlyFileView";
import { Button } from "./ui/button";

/** Past this many names, the folder itself tells more. */
const MAX_NAMED_FILES = 100;

/** What a move left behind, with Cloud's reason, and a way to the artifact files it left here. `host` names the remote computer that has them instead. */
export function MoveWarnings({ sessionId, host, warnings }: { sessionId: string; host?: string; warnings?: MoveWarning[] }) {
	const { t } = useTranslation();
	const open = useOpenSessionArtifacts();
	if (!warnings?.length) return null;
	return (
		<>
			<ul role="alert" className="space-y-1 text-sm text-warning">
				{warnings.map((warning) => (
					<li key={warning.kind}>
						{warning.kind === "localFiles"
							? t("move.warnLocalFiles")
							: warning.kind === "artifacts"
							? warning.files === 0
								? t("move.warnArtifactsUnknown")
								: t(host ? "move.warnArtifactsOnHost" : "move.warnArtifacts", { count: warning.files, size: formatBytes(warning.bytes), host })
							: warning.kind === "interface"
								? t("move.warnInterface", { agent: agentLabel(warning.reason) })
								: t(warning.kind === "transcript" ? "move.warnTranscript" : "move.warnSidecar", { reason: warning.reason })}
						{warning.kind === "localFiles" ? (
							<ul className="settings-thin-scrollbar mt-0.5 flex max-h-16 flex-wrap gap-x-2 overflow-y-auto text-caption text-muted-foreground" aria-label={t("move.localFiles")}>
								{warning.paths.slice(0, MAX_NAMED_FILES).map((file) => <li key={file} className="break-all">{file}</li>)}
							</ul>
						) : null}
						{warning.kind === "artifacts" && warning.paths?.length ? (
							<ul className="settings-thin-scrollbar mt-0.5 flex max-h-16 flex-wrap gap-x-2 overflow-y-auto text-caption text-settings-muted" aria-label={t("move.artifacts")}>
								{warning.paths.slice(0, MAX_NAMED_FILES).map((file) => <li key={file} className="break-all">{file}</li>)}
							</ul>
						) : null}
					</li>
				))}
			</ul>
			{!host && warnings.some((warning) => warning.kind === "artifacts") ? (
				<div className="flex flex-wrap items-center gap-2">
					<Button type="button" variant="secondary" size="sm" disabled={open.isPending} onClick={() => open.mutate({ sessionId, targetId: "file-manager" })}>
						{t("editor.openInTarget", { name: fileManagerName() })}
					</Button>
					{open.error ? <span role="alert" className="text-xs text-destructive">{open.error.message}</span> : null}
				</div>
			) : null}
		</>
	);
}
