import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pencil } from "@/components/app-icons";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_COLORS, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { useSetOrchestratorIdentity, type OrchestratorTarget } from "../../hooks/useProjectBot";
import { BotCharacterPicker } from "../bots/BotCharacterPicker";
import { BotColorPicker } from "../bots/BotColorPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/** Tells the General page that a look save started ("saving") or settled, for its save status. */
export const OrchestratorIdentitySaveContext = createContext<(phase: "idle" | "saving" | "saved") => void>(() => {});

/**
 * The top of an orchestrator's General page: the character carousel, the name under it, then the colours.
 * Each pick saves at once, as on the phone.
 */
export function OrchestratorLookSettings({ projectId, target, look, nameField, onSaved }: {
	projectId: string;
	target: OrchestratorTarget;
	/** The stored look token ("blue" or "blue.tuner"). */
	look?: string;
	/** The name, saved with the rest of the page's settings. */
	nameField?: ReactNode;
	onSaved?: (project: unknown) => void;
}) {
	const { t } = useTranslation();
	const write = useSetOrchestratorIdentity(projectId, target);
	const reportSave = useContext(OrchestratorIdentitySaveContext);
	const stored = look || BOT_COLORS[0];
	const [shown, setShown] = useState(stored);
	const [error, setError] = useState<string>();
	const seenStored = useRef(stored);
	const latestEdit = useRef(0);
	const confirmed = useRef({ look: stored, edit: 0 });
	useEffect(() => {
		if (write.isPending || seenStored.current === stored) return;
		seenStored.current = stored;
		confirmed.current = { look: stored, edit: latestEdit.current };
		setShown(stored);
	}, [stored, write.isPending]);

	const { color, character } = parseBotLook(shown);
	const change = (next: string) => {
		if (next === shown) return;
		const edit = ++latestEdit.current;
		setShown(next);
		setError(undefined);
		reportSave("saving");
		write.mutateAsync({ color: next }).then((result) => {
			if (edit > confirmed.current.edit) confirmed.current = { look: next, edit };
			reportSave("saved");
			onSaved?.((result as { project?: unknown } | undefined)?.project);
		}, (cause) => {
			reportSave("idle");
			if (edit !== latestEdit.current) return;
			setShown(confirmed.current.look);
			setError(apiErrorMessage(cause, t("settings.project.saveFailed")));
		});
	};

	return (
		<div className="settings-grouped-rows w-full" data-testid="orchestrator-identity">
			<div className="flex w-full flex-col items-center gap-3 px-6 py-6">
				<BotCharacterPicker size="hero" color={shown} value={character} onChange={(next) => change(botLookToken(color, next))} />
				{nameField}
				<BotColorPicker value={shown} onChange={(next) => change(botLookToken(next, character))} />
				{error ? <p role="alert" className="text-xs text-error">{error}</p> : null}
			</div>
		</div>
	);
}

/** The orchestrator's name as the card's title: click it to edit it in place. */
export function OrchestratorNameField({ id, label, value, invalid, describedBy, onChange }: {
	id: string;
	label: string;
	value: string;
	invalid?: boolean;
	describedBy?: string;
	onChange: (value: string) => void;
}) {
	const { t } = useTranslation();
	const [editing, setEditing] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (!editing) return;
		input.current?.focus();
		input.current?.select();
	}, [editing]);

	if (editing) {
		return (
			<Input
				ref={input}
				id={id}
				aria-label={label}
				aria-describedby={describedBy}
				aria-invalid={invalid || undefined}
				value={value}
				onChange={(event) => onChange(event.target.value)}
				onBlur={() => setEditing(false)}
				onKeyDown={(event) => {
					if (event.key !== "Enter" && event.key !== "Escape") return;
					event.preventDefault();
					event.stopPropagation();
					setEditing(false);
				}}
				className="h-10 max-w-sm text-center"
			/>
		);
	}
	return (
		<Button type="button" variant="ghost" size="none" aria-label={t("settings.field.edit", { label })} aria-describedby={describedBy} onClick={() => setEditing(true)} className="h-10 max-w-full">
			<span className="flex min-w-0 items-center gap-2 px-3">
				<span className="truncate text-heading-sm font-semibold text-foreground" title={value}>{value}</span>
				<Pencil aria-hidden="true" className="size-icon-md text-muted-foreground" />
			</span>
		</Button>
	);
}
