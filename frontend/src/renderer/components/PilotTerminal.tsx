import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloseShellTerminal, useOpenShellTerminal, useShellTerminals } from "../hooks/useShellTerminals";
import { useShellMaybe } from "../lib/shell-context";
import { clampTerminalFontSize, initialTerminalFontSize, terminalFontSizeStorageKey } from "../lib/terminal-font-size";
import type { PilotTab } from "../lib/pilot-layout";
import { useResolvedTheme } from "../stores/ui-store";
import { TerminalPane } from "./TerminalPane";

type TerminalTab = Extract<PilotTab, { kind: "terminal" }>;

/**
 * The body of a terminal tab. It shows a local shell with the same xterm and
 * pty code as the shell tabs of a session. No second terminal stack exists.
 */
export function PilotTerminal({ tab }: { tab: TerminalTab }) {
	const { t } = useTranslation();
	const theme = useResolvedTheme();
	const shell = useShellMaybe();
	const { data, isSuccess } = useShellTerminals();
	const [fontSize, setFontSize] = useState(initialTerminalFontSize);
	const terminal = data?.find(item => item.handleId === tab.handle);
	if (!terminal) return isSuccess ? <p className="pilot-pane-empty">{t("pilot.terminal.ended")}</p> : null;
	return <div className="pilot-terminal" data-testid="pilot-terminal">
		<TerminalPane
			daemonReady={shell ? shell.daemonStatus.state === "ready" : true}
			fontSize={fontSize}
			focusRequested
			onChangeFontSize={delta => setFontSize(current => {
				const next = clampTerminalFontSize(current + delta);
				window.localStorage?.setItem(terminalFontSizeStorageKey, String(next));
				return next;
			})}
			terminalTarget={{ kind: "shell", handleId: terminal.handleId, generation: terminal.createdAt, title: terminal.title }}
			theme={theme}
		/>
	</div>;
}

/** Opens a new local shell and gives back its tab. A failed start gives nothing. */
export function useOpenTerminalTab() {
	const open = useOpenShellTerminal();
	return async (project: string): Promise<TerminalTab | undefined> => {
		const shell = await open.mutateAsync({}).catch(() => null);
		return shell ? { kind: "terminal", project, handle: shell.handleId } : undefined;
	};
}

/** Destroys the shell of a terminal tab. The tab itself closes in the layout store. */
export function useDestroyTerminal() {
	const close = useCloseShellTerminal();
	return (tab: PilotTab) => { if (tab.kind === "terminal") close.mutate(tab.handle); };
}
