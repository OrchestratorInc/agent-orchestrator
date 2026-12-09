import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BOT_CHARACTERS, type BotCharacter, type BotColor, botLookToken } from "../../lib/bot-palette";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { BotCharacterPicker } from "./BotCharacterPicker";
import { BotColorPicker } from "./BotColorPicker";

/**
 * A bot's look and name, in the pop-up that makes a bot or a new orchestrator
 * and that an orchestrator opens with the first time: the character, its
 * colour and a name, then one action. Mount inside a Dialog.
 */
export function BotIdentityContent({
	title,
	name,
	onNameChange,
	color,
	onColorChange,
	character,
	onCharacterChange,
	submitLabel,
	submitDisabled,
	busy,
	error,
	onSubmit,
	onClose,
	leading,
	footer,
}: {
	title: string;
	name: string;
	onNameChange: (name: string) => void;
	color: BotColor;
	onColorChange: (color: BotColor) => void;
	character: BotCharacter;
	onCharacterChange: (character: BotCharacter) => void;
	submitLabel: string;
	submitDisabled?: boolean;
	busy?: boolean;
	error?: string;
	onSubmit: () => void;
	onClose: () => void;
	/** Before the title, such as a back button to the step before. */
	leading?: ReactNode;
	/** Under the name, such as where the new orchestrator runs. */
	footer?: ReactNode;
}) {
	const { t } = useTranslation();
	const look = botLookToken(color, character);
	return (
		<DialogContent showCloseButton={false} className="max-w-[32rem] gap-4 rounded-(--radius-panel) bg-popover px-4 pt-4 pb-4 text-popover-foreground">
			{leading}
			<CloseButton floating aria-label={t("common.close")} onClick={onClose} />
			<DialogHeader className="items-center text-center">
				<DialogTitle className="text-lg">{title}</DialogTitle>
				<p className="text-xs tabular-nums text-muted-foreground">{t("bots.character.count", { current: BOT_CHARACTERS.indexOf(character) + 1, total: BOT_CHARACTERS.length })}</p>
			</DialogHeader>
			<div className="rounded-2xl bg-black/60 px-3 pt-10 pb-6">
				<BotCharacterPicker color={look} value={character} onChange={onCharacterChange} disabled={busy} />
			</div>
			<div className="flex justify-center">
				<BotColorPicker value={color} onChange={onColorChange} disabled={busy} />
			</div>
			<form
				className="flex items-center gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					if (!submitDisabled && !busy && name.trim()) onSubmit();
				}}
			>
				<Input
					aria-label={t("bots.name")}
					value={name}
					maxLength={64}
					autoFocus
					disabled={busy}
					onChange={(event) => onNameChange(event.target.value)}
					// Out of the shared field style: no edge at rest, a thin focus ring while typing.
					data-field="none"
					className="h-9 flex-1 border-0 shadow-none focus-visible:ring-1 focus-visible:ring-ring/55"
				/>
				<Button type="submit" variant="primary" disabled={busy || submitDisabled || !name.trim()}>{submitLabel}</Button>
			</form>
			{footer}
			{error ? <p role="alert" className="text-sm text-error">{error}</p> : null}
		</DialogContent>
	);
}
