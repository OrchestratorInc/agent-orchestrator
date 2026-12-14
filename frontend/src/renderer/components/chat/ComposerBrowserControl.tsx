import { useTranslation } from "react-i18next";
import { QuestionMark } from "@/components/app-icons";
import { Button } from "@/components/ui/button";
import { Pressable } from "@/components/ui/pressable";

export type ComposerBrowserControlProps = {
	/** The routed session's Browser view; nothing shows without one. */
	viewId: string;
	/** Set while a person holds this session's browser. */
	personControl?: { holdId: string; reason?: string };
	/** Shows this session's Browser panel. */
	onReveal: () => void;
};

/**
 * The browser handoff tab at the composer's top-right edge while a person has
 * this session's browser: Give back, or the agent's reason with Done.
 */
export function ComposerBrowserControl({ viewId, personControl, onReveal }: ComposerBrowserControlProps) {
	const { t } = useTranslation();
	if (!viewId || !personControl) return null;

	const reason = personControl.reason;
	return (
		<div className="chat-composer-handoff" data-testid="composer-browser-handoff" role="status">
			<Pressable
				className="flex h-7 min-w-0 items-center gap-1.5 rounded-sm text-xs focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
				onClick={onReveal}
				title={reason ?? t("browser.youHaveControlLabel")}
				aria-label={reason ? t("browser.agentAsksLabel", { reason }) : t("browser.youHaveControlLabel")}
			>
				{reason ? <QuestionMark aria-hidden="true" className="size-icon-sm shrink-0 text-status-in-review" /> : null}
				<span className={reason ? "truncate text-foreground" : "truncate text-muted-foreground"}>
					{reason ?? t("browser.youHaveControl")}
				</span>
			</Pressable>
			<Button
				type="button"
				size="xs"
				variant="primary"
				className="shrink-0"
				onClick={() => void window.ao?.browser.giveBack({ viewId, holdId: personControl.holdId })}
			>
				{reason ? t("browser.handoffDone") : t("browser.giveBack")}
			</Button>
		</div>
	);
}
