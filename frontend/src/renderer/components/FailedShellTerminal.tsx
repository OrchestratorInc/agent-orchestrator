import { useTranslation } from "react-i18next";
import { RotateCcw } from "@/components/app-icons";
import { useOpenShellTerminal, type ShellTerminal } from "../hooks/useShellTerminals";
import { apiErrorMessage } from "../lib/api-client";
import type { HostId } from "../lib/hosts";
import { Button } from "./ui/button";

/**
 * The pane of a shell tab whose create request failed: for a Cloud shell,
 * most often the session could not be woken (a plan limit, a session that
 * must retry its startup, or one that was deleted). It says why and offers to
 * try again; closing the tab discards it.
 */
export function FailedShellTerminal({ shell, hostId }: { shell: ShellTerminal; hostId?: HostId }) {
	const { t } = useTranslation();
	const { retry } = useOpenShellTerminal(hostId);
	return (
		<div
			aria-label={t("terminal.shellOpenFailed")}
			className="terminal-surface flex h-full items-center justify-center p-6"
			data-testid="failed-shell-terminal"
			role="region"
		>
			<div className="flex flex-col items-start gap-3">
				<h2 className="text-sm font-medium text-foreground">{t("terminal.shellOpenFailed")}</h2>
				<p className="max-w-content-max text-xs text-destructive" role="alert">
					{apiErrorMessage(shell.openError)}
				</p>
				<Button type="button" variant="primary" onClick={() => retry(shell.handleId)}>
					<RotateCcw className="size-icon-base" aria-hidden="true" />
					{t("terminal.retryOpenShell")}
				</Button>
			</div>
		</div>
	);
}
