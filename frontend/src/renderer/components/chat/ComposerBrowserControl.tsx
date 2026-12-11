import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { QuestionMark } from "@/components/app-icons";
import { Button } from "@/components/ui/button";
import { Pressable } from "@/components/ui/pressable";

// Take control stays this long after a command ends, so the gap between two
// scripts neither hides it under the pointer nor makes the row jump.
const TAKE_CONTROL_LINGER_MS = 4_000;

export type ComposerBrowserControlProps = {
	/** The routed session's Browser view; nothing shows without one. */
	viewId: string;
	/** Set while a person holds this session's browser. */
	personControl?: { holdId: string; reason?: string };
	/** The agent is driving this session's browser right now. */
	agentActive: boolean;
	/** Shows this session's Browser panel. */
	onReveal: () => void;
};

/**
 * The browser handoff tab at the composer's top-right edge: Take control while
 * the agent works, Give back while the person has it, and the agent's reason
 * with Done when the agent asked. It speaks for one session's view only.
 */
export function ComposerBrowserControl({ viewId, personControl, agentActive, onReveal }: ComposerBrowserControlProps) {
	const { t } = useTranslation();
	const working = useLinger(agentActive, TAKE_CONTROL_LINGER_MS);
	if (!viewId || (!personControl && !working)) return null;
	const setPersonControl = (person: boolean, holdId?: string) =>
		void window.ao?.browser.setPersonControl({ viewId, person, ...(holdId ? { holdId } : {}) });

	if (!personControl) {
		return (
			<div className="chat-composer-handoff" data-testid="composer-browser-handoff">
				<Button
					type="button"
					size="xs"
					variant="quiet"
					onClick={() => {
						setPersonControl(true);
						onReveal();
					}}
				>
					{t("browser.takeControl")}
				</Button>
			</div>
		);
	}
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
				onClick={() => setPersonControl(false, personControl.holdId)}
			>
				{reason ? t("browser.handoffDone") : t("browser.giveBack")}
			</Button>
		</div>
	);
}

/** `value`, held true for `ms` after it turns false. */
function useLinger(value: boolean, ms: number): boolean {
	const [held, setHeld] = useState(value);
	useEffect(() => {
		if (value) {
			setHeld(true);
			return;
		}
		const timer = window.setTimeout(() => setHeld(false), ms);
		return () => window.clearTimeout(timer);
	}, [value, ms]);
	return value || held;
}
