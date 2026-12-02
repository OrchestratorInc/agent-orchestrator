import { Check } from "@/components/app-icons";
import { Fragment, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const LETTERS = ["A", "B", "C", "D", "E", "F"];

/** The bot setup card's frame: the question cards and the repo setup cards share it. */
export const SETUP_CARD_CLASS = "flex flex-col gap-2 rounded-xl border border-border bg-card p-3 outline-none";

export type Choice = {
	id: string;
	label: string;
	hint?: string;
	badge?: string;
	/** Set on a choice that toggles (a repo): listed after the lettered choices, with a check box. */
	checked?: boolean;
	/** Opens a field for the user's own words. */
	field?: { placeholder: string; onSubmit: (text: string) => void };
	onChoose?: () => void;
};

function ChoiceBody({ letter, choice }: { letter: string; choice: Choice }) {
	return (
		<>
			{choice.checked === undefined ? (
				<span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border text-xs font-medium text-muted-foreground">{letter}</span>
			) : (
				<span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center">
					<span className={cn("flex size-4 items-center justify-center rounded border", choice.checked ? "border-foreground bg-foreground text-background" : "border-border")}>
						{choice.checked ? <Check className="size-3" /> : null}
					</span>
				</span>
			)}
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
					<span className="truncate">{choice.label}</span>
					{choice.badge ? <span className="shrink-0 text-xs text-muted-foreground">{choice.badge}</span> : null}
				</span>
				{choice.hint ? <span className="truncate text-xs text-muted-foreground">{choice.hint}</span> : null}
			</span>
		</>
	);
}

const choiceClass = (active: boolean) =>
	cn(
		"flex w-full min-w-0 items-center justify-start gap-3 whitespace-normal rounded-lg px-2.5 py-2 text-left focus-visible:ring-2 focus-visible:ring-ring/60",
		active && "bg-accent/50",
	);

/**
 * One open question as a card of lettered choices. Answer by click, by the
 * letter key, or with the arrows and Enter. A choice with a field opens it in
 * place; Enter there saves it and Escape closes it. Choices that toggle (repos)
 * come after the lettered ones, under `listLabel`, with `listHint` below them.
 */
export function QuestionCard({ question, choices: given, busy, error, footer, listLabel, listHint }: {
	question: string;
	choices: Choice[];
	busy: boolean;
	error?: string;
	footer?: ReactNode;
	listLabel?: string;
	listHint?: string;
}) {
	const lettered = given.filter((choice) => choice.checked === undefined);
	const toggles = given.filter((choice) => choice.checked !== undefined);
	const choices = [...lettered, ...toggles];
	const cardRef = useRef<HTMLDivElement>(null);
	const [active, setActive] = useState(0);
	const [fieldOpen, setFieldOpen] = useState<string>();
	const [draft, setDraft] = useState("");
	useEffect(() => {
		setActive(0);
		setFieldOpen(undefined);
		setDraft("");
		cardRef.current?.focus({ preventScroll: true });
	}, [question]);

	const choose = (index: number) => {
		const choice = choices[index];
		if (!choice || busy) return;
		setActive(index);
		if (choice.field) {
			setFieldOpen(choice.id);
			return;
		}
		choice.onChoose?.();
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.target instanceof HTMLInputElement || event.metaKey || event.ctrlKey || event.altKey) return;
		const letter = LETTERS.indexOf(event.key.toUpperCase());
		if (event.key.length === 1 && letter >= 0 && letter < lettered.length) {
			event.preventDefault();
			choose(letter);
		} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			setActive((current) => (current + step + choices.length) % choices.length);
		} else if (event.key === "Enter" && event.target === cardRef.current) {
			event.preventDefault();
			choose(active);
		}
	};

	return (
		<div
			ref={cardRef}
			tabIndex={-1}
			role="group"
			aria-label={question}
			onKeyDown={onKeyDown}
			className={SETUP_CARD_CLASS}
			data-setup-question=""
		>
			<p className="px-1 text-sm font-medium text-foreground">{question}</p>
			<ul className="flex flex-col gap-0.5">
				{choices.map((choice, index) => {
					const heading = index === lettered.length && listLabel ? (
						<li aria-hidden="true" className="px-2.5 pt-3 pb-1 text-xs font-medium text-muted-foreground">{listLabel}</li>
					) : null;
					const letter = LETTERS[index] ?? "";
					if (choice.field && fieldOpen === choice.id) {
						const submit = () => {
							const text = draft.trim();
							if (text) choice.field?.onSubmit(text);
						};
						return (
							<li key={choice.id} className="flex items-center gap-3 px-2.5 py-1">
								<span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border text-xs font-medium text-muted-foreground">{letter}</span>
								<Input
									aria-label={choice.label}
									autoFocus
									value={draft}
									maxLength={4096}
									disabled={busy}
									placeholder={choice.field.placeholder}
									onChange={(event) => setDraft(event.target.value)}
									onKeyDown={(event) => {
										if (event.key === "Enter") {
											event.preventDefault();
											submit();
										}
										if (event.key === "Escape") {
											event.preventDefault();
											setFieldOpen(undefined);
											cardRef.current?.focus();
										}
									}}
									className="h-8"
								/>
							</li>
						);
					}
					return (
						<Fragment key={choice.id}>
						{heading}
						<li>
							<Button
								type="button"
								variant="ghost"
								size="none"
								disabled={busy}
								aria-pressed={choice.checked}
								className={choiceClass(active === index)}
								onMouseEnter={() => setActive(index)}
								onClick={() => choose(index)}
							>
								<ChoiceBody letter={letter} choice={choice} />
							</Button>
						</li>
						</Fragment>
					);
				})}
			</ul>
			{listHint ? <p className="px-2.5 text-xs text-muted-foreground">{listHint}</p> : null}
			{error ? <p role="alert" className="px-1 text-sm text-error">{error}</p> : null}
			{footer ? <div className="flex justify-end px-1">{footer}</div> : null}
		</div>
	);
}
