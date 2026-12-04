import { createContext, useContext, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, ExternalLink } from "@/components/app-icons";
import type { ReportCardRef } from "../../types/conversation";
import { Button } from "../ui/button";

type AnswerReportCard = (answer: string) => unknown;

const ReportCardAnswerContext = createContext<AnswerReportCard | undefined>(undefined);

/** Provides the action that sends a clicked answer as the user's next message. */
export function ReportCardAnswerProvider({ onAnswer, children }: { onAnswer?: AnswerReportCard; children: ReactNode }) {
	return <ReportCardAnswerContext.Provider value={onAnswer}>{children}</ReportCardAnswerContext.Provider>;
}

/**
 * The question a worker put on its turn-end report: the question, one button per
 * answer (the recommended one carries the accent), the reason, and links worth
 * opening first. A click sends the answer as the user's next message and settles
 * the card on it; a failed send frees the buttons again.
 */
export function ReportCardRow({ card }: { card: ReportCardRef }) {
	const { t } = useTranslation();
	const onAnswer = useContext(ReportCardAnswerContext);
	const [answer, setAnswer] = useState<string | undefined>();
	const options = card.options ?? [];

	const choose = async (option: string) => {
		if (!onAnswer || answer !== undefined) return;
		setAnswer(option);
		try {
			await onAnswer(option);
		} catch {
			setAnswer(undefined);
		}
	};

	return (
		<div className="flex min-w-0 max-w-full flex-col gap-2 rounded-(--radius-control) border border-border bg-card px-3 py-2.5 text-sm" data-testid="report-card">
			<p className="min-w-0 text-foreground [overflow-wrap:anywhere]">{card.question}</p>
			{card.reason ? <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{card.reason}</p> : null}
			{options.length > 0 ? (
				<div aria-label={t("chat.reportCard.answers")} className="flex flex-wrap gap-1.5" role="group">
					{options.map((option) => {
						const recommended = option === card.recommended;
						const chosen = option === answer;
						return (
							<Button
								aria-pressed={chosen}
								disabled={!onAnswer || (answer !== undefined && !chosen)}
								key={option}
								onClick={() => void choose(option)}
								size="sm"
								title={recommended ? t("chat.reportCard.recommended") : undefined}
								variant={recommended ? "accent" : "secondary"}
							>
								{chosen ? <Check aria-hidden="true" className="size-3.5" /> : null}
								{option}
								{recommended ? <span className="sr-only"> ({t("chat.reportCard.recommended")})</span> : null}
							</Button>
						);
					})}
				</div>
			) : null}
			{card.links?.length ? (
				<ul aria-label={t("chat.reportCard.links")} className="flex min-w-0 flex-col gap-0.5 text-xs">
					{card.links.map((link) => (
						<li className="min-w-0" key={link}>
							<Button asChild className="max-w-full" variant="link">
								<a href={link} rel="noreferrer noopener" target="_blank">
									<ExternalLink aria-hidden="true" className="size-3" />
									<span className="min-w-0 truncate">{link}</span>
								</a>
							</Button>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}
