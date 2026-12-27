import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Pressable } from "@/components/ui/pressable";

export type ComposerBrowserControlProps = {
	/** The routed session's Browser view; nothing shows without one. */
	viewId: string;
	/** Set while a person holds this session's browser. */
	personControl?: { holdId: string };
	/** Shows this session's Browser panel. */
	onReveal: () => void;
};

/**
 * The tab at the composer's top-right edge while a person has this session's
 * browser, with Give back.
 */
export function ComposerBrowserControl({ viewId, personControl, onReveal }: ComposerBrowserControlProps) {
	const { t } = useTranslation();
	if (!viewId || !personControl) return null;

	return (
		<div className="chat-composer-handoff" data-testid="composer-browser-handoff" role="status">
			<Pressable
				className="flex h-7 min-w-0 items-center gap-1.5 rounded-sm text-xs focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
				onClick={onReveal}
				title={t("browser.youHaveControlLabel")}
				aria-label={t("browser.youHaveControlLabel")}
			>
				<span className="truncate text-muted-foreground">{t("browser.youHaveControl")}</span>
			</Pressable>
			<Button
				type="button"
				size="xs"
				variant="primary"
				className="shrink-0"
				onClick={() => void window.ao?.browser.giveBack({ viewId, holdId: personControl.holdId })}
			>
				{t("browser.giveBack")}
			</Button>
		</div>
	);
}
