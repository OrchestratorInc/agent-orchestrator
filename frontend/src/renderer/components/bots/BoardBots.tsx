import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useBots } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { type BotChip, type BotFace, botChips, botForSession, filterSessionsByBot, resolveBotFilter } from "../../lib/bot-board";
import { Button } from "../ui/button";
import { BotMascot } from "./BotMascot";

type BotOwned = { botId?: string };

export type BoardBots<T extends BotOwned> = {
	/** The chip row, or null when no bot has a card here (or Bots Experience is off). */
	chips: ReactNode;
	/** The cards the selected chip keeps; every card when none is selected. */
	filter: (sessions: readonly T[]) => T[];
	/** A card's bot face, for the card's tag slot. Undefined for a non-bot card. */
	faceFor: (session: BotOwned) => ReactNode;
};

/**
 * Bots on a board: a row of bot chips that filters the cards by `botId`, and
 * the bot's face on each card it started. Lanes and status are untouched, a
 * card stays where the daemon put it. The selection resets when the board's
 * scope changes. While Bots Experience is off the board ignores `botId`: no
 * chips, no faces, every card shown, and the bots are not fetched. Bots are
 * this machine's, so a remote host's board (`local` false) reads none of it.
 */
export function useBoardBots<T extends BotOwned>(sessions: readonly T[], scopeKey: string, local = true): BoardBots<T> {
	const enabled = useBotsExperience(local);
	const bots = useBots(enabled).data;
	const [selection, setSelection] = useState<{ scope: string; botId: string | null }>({ scope: scopeKey, botId: null });
	const faces = useMemo<BotFace[]>(() => (enabled ? (bots ?? []).map(({ id, name, color }) => ({ id, name, color })) : []), [bots, enabled]);
	const selectedBotId = selection.scope === scopeKey ? resolveBotFilter(selection.botId, faces) : null;
	const chips = useMemo(() => botChips(sessions, faces, selectedBotId), [faces, selectedBotId, sessions]);

	return {
		chips: enabled && chips.length > 0 ? (
			<BoardBotChips
				chips={chips}
				selectedBotId={selectedBotId}
				onSelect={(botId) => setSelection({ scope: scopeKey, botId })}
			/>
		) : null,
		filter: (list) => (enabled ? filterSessionsByBot(list, selectedBotId) : [...list]),
		faceFor: (session) => {
			if (!enabled) return undefined;
			const face = botForSession(session, faces);
			return face ? <BotFaceTag face={face} /> : undefined;
		},
	};
}

export function BoardBotChips({ chips, selectedBotId, onSelect }: {
	chips: readonly BotChip[];
	selectedBotId: string | null;
	onSelect: (botId: string | null) => void;
}) {
	const { t } = useTranslation();
	return (
		<div role="group" aria-label={t("bots.board.filter")} className="flex shrink-0 flex-wrap items-center gap-1 px-3 pt-2" data-testid="board-bot-chips">
			{chips.map((chip) => {
				const selected = chip.id === selectedBotId;
				return (
					<Button
						key={chip.id}
						type="button"
						size="sm"
						variant="quiet"
						aria-pressed={selected}
						aria-label={t("bots.board.chip", { name: chip.name, count: chip.count })}
						data-telemetry-id="board.bot_chip"
						className="gap-1.5"
						onClick={() => onSelect(selected ? null : chip.id)}
					>
						<BotMascot color={chip.color} baton={false} size="xs" />
						<span className="max-w-40 truncate">{chip.name}</span>
						<span className="tabular-nums text-passive">{chip.count}</span>
					</Button>
				);
			})}
		</div>
	);
}

/** A card's bot face: the mascot in the bot's colour and its name, in the card's tag slot. */
export function BotFaceTag({ face }: { face: BotFace }) {
	const { t } = useTranslation();
	return (
		<span
			className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full bg-muted py-0.5 pl-1 pr-2 text-2xs font-medium text-muted-foreground"
			data-bot-face=""
			title={t("bots.board.startedBy", { name: face.name })}
		>
			<BotMascot color={face.color} baton={false} size="xs" />
			<span className="min-w-0 truncate">{face.name}</span>
		</span>
	);
}
