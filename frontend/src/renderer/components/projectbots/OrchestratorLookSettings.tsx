import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ProjectSettingsRow } from "@aoagents/product-ui";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_COLORS } from "../../lib/bot-palette";
import { useSetOrchestratorIdentity, type OrchestratorTarget } from "../../hooks/useProjectBot";
import { BotLookPopover } from "../bots/BotLookPopover";

/** The orchestrator's colour and character on its General page; each pick saves at once, as on the phone. */
export function OrchestratorLookSettings({ projectId, target, name, look, onSaved }: {
	projectId: string;
	target: OrchestratorTarget;
	name: string;
	/** The stored look token ("blue" or "blue.tuner"). */
	look?: string;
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

	return <>
		<ProjectSettingsRow label={t("settings.orchestrator.look")}>
			<BotLookPopover name={name} look={shown} size="md" className="-my-1 p-0.5" onChange={change} />
		</ProjectSettingsRow>
		{error ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{error}</p> : null}
	</>;
}
