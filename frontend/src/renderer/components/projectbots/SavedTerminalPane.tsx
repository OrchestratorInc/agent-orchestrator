import { Terminal } from "@xterm/xterm";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type SavedTerminal, type TerminalLine, useSavedTerminal, useTerminalTranscript } from "../../hooks/useSavedTerminal";
import { apiErrorMessage } from "../../lib/api-client";
import { initialTerminalFontSize } from "../../lib/terminal-font-size";
import { buildTerminalThemes } from "../../lib/terminal-themes";
import { cn } from "../../lib/utils";
import { useResolvedTheme } from "../../stores/ui-store";
import { BotNotice } from "../bots/BotChatSurface";
import { Button } from "../ui/button";

const DEFAULT_COLS = 120;
const SCROLLBACK_LINES = 50_000;

/**
 * The orchestrator's V1 terminal chat, to read only: the terminal as it closed. One that was not kept, or that an agent
 * drew full-screen and so holds its last screen alone, is written out from the conversation instead. `continued` is a
 * session that went on in Chat.
 */
export function SavedTerminalPane({ sessionId, hostId, cloudOrgId, continued, note }: { sessionId: string; hostId?: string; cloudOrgId?: string; continued: boolean; note?: string }) {
	const { t } = useTranslation();
	const saved = useSavedTerminal(sessionId, { hostId, cloudOrgId, output: true });
	const [fullScreen, setFullScreen] = useState(false);
	const written = saved.isSuccess && (!saved.data.data || fullScreen) && !cloudOrgId;
	const transcript = useTerminalTranscript(sessionId, { hostId, movedAt: saved.data?.movedAt ?? undefined, continued, enabled: written });
	const error = saved.error ?? (saved.data?.data ? null : transcript.error);
	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			<div className="min-h-0 flex-1">
				{error ? (
					<BotNotice alert action={<Button size="sm" variant="outline" onClick={() => void (saved.error ? saved.refetch() : transcript.retry())}>{t("projectBots.chat.retry")}</Button>}>
						{apiErrorMessage(error, t("projectBots.chat.savedTerminalFailed"))}
					</BotNotice>
				) : saved.isPending || transcript.reading ? (
					<BotNotice>{t("orchestratorView.loading")}</BotNotice>
				) : transcript.lines.length > 0 ? (
					<TerminalTranscript lines={transcript.lines} loadEarlier={transcript.loadEarlier} loadingEarlier={transcript.loadingEarlier} />
				) : saved.data?.data ? (
					<SavedTerminalScreen saved={saved.data} onFullScreen={setFullScreen} />
				) : (
					<BotNotice>{t("projectBots.chat.savedTerminalNotKept")}</BotNotice>
				)}
			</div>
			{note ? <p className="shrink-0 border-t border-border px-4 py-2 text-center text-sm text-muted-foreground">{note}</p> : null}
		</div>
	);
}

function SavedTerminalScreen({ saved, onFullScreen }: { saved: SavedTerminal; onFullScreen: (fullScreen: boolean) => void }) {
	const { t } = useTranslation();
	const hostRef = useRef<HTMLDivElement>(null);
	const theme = useResolvedTheme();
	const termRef = useRef<Terminal | null>(null);
	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const term = new Terminal({
			cols: saved.cols || DEFAULT_COLS,
			rows: saved.rows || undefined,
			allowProposedApi: true,
			disableStdin: true,
			cursorInactiveStyle: "none",
			drawBoldTextInBrightColors: true,
			fontFamily: getComputedStyle(host).getPropertyValue("--font-mono").trim() || "monospace",
			fontSize: initialTerminalFontSize(),
			lineHeight: 1.35,
			scrollback: SCROLLBACK_LINES,
			vtExtensions: { colorSchemeQuery: false },
			theme: buildTerminalThemes()[theme],
		});
		termRef.current = term;
		term.loadAddon(new Unicode11Addon());
		term.unicode.activeVersion = "11";
		term.open(host);
		// Drawn at its own width first, then wrapped to the page as a resized terminal does.
		const fit = () => {
			const cell = term.dimensions?.css.cell;
			if (!cell?.width || !cell.height || host.clientHeight === 0) return;
			term.resize(Math.min(saved.cols || DEFAULT_COLS, Math.max(2, Math.floor(host.clientWidth / cell.width))), Math.max(1, Math.floor(host.clientHeight / cell.height)));
		};
		let observer: ResizeObserver | undefined;
		term.write(Uint8Array.from(atob(saved.data ?? ""), (char) => char.charCodeAt(0)), () => queueMicrotask(() => {
			// Not in the callback itself: a resize there makes xterm write the same output again.
			if (termRef.current !== term) return;
			onFullScreen(term.buffer.active.type === "alternate");
			fit();
			term.scrollToBottom();
			observer = new ResizeObserver(fit);
			observer.observe(host);
		}));
		return () => {
			observer?.disconnect();
			termRef.current = null;
			term.dispose();
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- a theme change recolours the open terminal below
	}, [saved, onFullScreen]);
	useEffect(() => {
		if (termRef.current) termRef.current.options.theme = buildTerminalThemes()[theme];
	}, [theme]);
	return (
		<div className="terminal-surface h-full overflow-hidden bg-terminal-opaque p-3">
			<div ref={hostRef} role="document" aria-label={t("projectBots.chat.savedTerminal")} className="h-full overflow-hidden" />
		</div>
	);
}

function TerminalTranscript({ lines, loadEarlier, loadingEarlier }: { lines: readonly TerminalLine[]; loadEarlier?: () => void; loadingEarlier: boolean }) {
	const { t } = useTranslation();
	const boxRef = useRef<HTMLDivElement>(null);
	const fromEnd = useRef(0);
	useLayoutEffect(() => {
		// Opens on the newest line, and stays where it was read as earlier ones arrive above.
		const box = boxRef.current;
		if (box) box.scrollTop = box.scrollHeight - fromEnd.current;
	}, [lines]);
	return (
		<div
			ref={boxRef}
			role="document"
			aria-label={t("projectBots.chat.savedTerminal")}
			// eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- lets the keyboard scroll it
			tabIndex={0}
			onScroll={(event) => { fromEnd.current = event.currentTarget.scrollHeight - event.currentTarget.scrollTop; }}
			className="h-full overflow-y-auto bg-terminal-opaque p-3 font-mono text-sm outline-none"
		>
			{loadEarlier ? <Button size="sm" variant="quiet" disabled={loadingEarlier} onClick={loadEarlier}>{t("sideChat.loadEarlierMessages")}</Button> : null}
			{lines.map((line) => (
				<div key={line.key} className={cn("mb-4 flex gap-2 whitespace-pre-wrap", line.kind === "tool" ? "text-muted-foreground" : "text-foreground", line.kind === "user" && "bg-muted")}>
					<span aria-hidden="true" className={cn("shrink-0", line.kind === "tool" ? (line.failed ? "text-error" : "text-success") : "")}>{line.kind === "user" ? "❯" : "●"}</span>
					<span className="min-w-0 wrap-anywhere">{line.kind === "agent" ? <TerminalText text={line.text} /> : line.text}</span>
				</div>
			))}
		</div>
	);
}

/** Bold and code as a terminal shows them, without their Markdown marks. */
function TerminalText({ text }: { text: string }) {
	return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/).map((part, index) => (
		<Fragment key={index}>
			{index % 2 === 0 ? part : part.startsWith("`") ? <span className="text-working">{part.slice(1, -1)}</span> : <strong>{part.slice(2, -2)}</strong>}
		</Fragment>
	));
}
