import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pencil } from "@/components/app-icons";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_COLORS } from "../../lib/bot-palette";
import { useSetOrchestratorIdentity, type OrchestratorTarget } from "../../hooks/useProjectBot";
import { BotLookPopover } from "../bots/BotLookPopover";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/**
 * The top of an orchestrator's General page: the bot, large, whose look opens the character and colour picker
 * (each pick saves at once, as on the phone), with its name under it.
 */
export function OrchestratorLookSettings({ projectId, target, name, look, nameField, onSaved }: {
	projectId: string;
	target: OrchestratorTarget;
	name: string;
	/** The stored look token ("blue" or "blue.tuner"). */
	look?: string;
	/** The name, saved with the rest of the page's settings. */
	nameField?: ReactNode;
	onSaved?: (project: unknown) => void;
}) {
	const { t } = useTranslation();
	const write = useSetOrchestratorIdentity(projectId, target);
	const stored = look || BOT_COLORS[0];
	const [shown, setShown] = useState(stored);
	const [error, setError] = useState<string>();
	const seenStored = useRef(stored);
	useEffect(() => {
		if (write.isPending || seenStored.current === stored) return;
		seenStored.current = stored;
		setShown(stored);
	}, [stored, write.isPending]);

	const change = (next: string) => {
		if (next === shown) return;
		const before = shown;
		setShown(next);
		setError(undefined);
		write.mutate({ color: next }, {
			onSuccess: (result) => onSaved?.((result as { project?: unknown } | undefined)?.project),
			onError: (cause) => {
				setShown(before);
				setError(apiErrorMessage(cause, t("settings.project.saveFailed")));
			},
		});
	};

	return (
		<div className="settings-grouped-rows w-full" data-testid="orchestrator-identity">
			<div className="flex w-full flex-col items-center gap-4 px-6 pt-8 pb-6">
				<BotLookPopover name={name} look={shown} size="xl" onChange={change} />
				{nameField}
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
