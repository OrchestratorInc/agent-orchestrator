import type { HTMLAttributes, InputHTMLAttributes, ReactNode, Ref } from "react";
import { ChevronDown, ChevronUp, X } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";

/** Shared presentation for contextual find; each viewer owns its search engine. */
export function FindBar({ label, rootRef, inputRef, inputProps, status, matches, error, disabled, onPrevious, onNext, onClose, children, ...props }: HTMLAttributes<HTMLDivElement> & {
	label: string;
	rootRef?: Ref<HTMLDivElement>;
	inputRef: Ref<HTMLInputElement>;
	inputProps: InputHTMLAttributes<HTMLInputElement>;
	status?: ReactNode;
	matches?: { active: number; total: number; partial?: boolean };
	error?: ReactNode;
	disabled: boolean;
	onPrevious: () => void;
	onNext: () => void;
	onClose: () => void;
}) {
	const { t } = useTranslation();
	return <div {...props} ref={rootRef} role="search" aria-label={label} className="z-overlay absolute top-3 right-3 w-80 max-w-[calc(100%-24px)] rounded-(--radius-overlay) border border-(--color-border-overlay) bg-overlay p-1 text-control shadow-(--shadow-popover) focus-within:ring-1 focus-within:ring-ring/40">
		<div className="flex items-center gap-1 pl-2">
			<input {...inputProps} ref={inputRef} type="search" aria-label={label} placeholder={label} className="min-w-0 flex-1 bg-transparent outline-none [&::-webkit-search-cancel-button]:hidden" />
			<div className="flex shrink-0 items-center">
				<span role="status" aria-live="polite" className="mr-1 inline-flex whitespace-nowrap text-xs text-muted-foreground tabular-nums empty:mr-0">
					{matches ? matches.total ? <>
						<span aria-hidden="true">{matches.active}/{matches.total}{matches.partial ? "+" : ""}</span>
						<span className="sr-only">{t("browser.find.matchCount", matches)}{matches.partial ? ` ${t("command.searching")}` : ""}</span>
					</> : t("browser.find.noResults") : status}
				</span>
				{!disabled ? <>
					<Button type="button" variant="quiet" size="icon-xs" aria-label={t("browser.find.previous")} onClick={onPrevious}><ChevronUp className="size-icon-md" /></Button>
					<Button type="button" variant="quiet" size="icon-xs" aria-label={t("browser.find.next")} onClick={onNext}><ChevronDown className="size-icon-md" /></Button>
				</> : null}
				<Button type="button" variant="quiet" size="icon-xs" aria-label={t("browser.find.close")} onClick={onClose}><X className="size-icon-md" /></Button>
			</div>
		</div>
		{error ? <div role="alert" className="px-2 pt-1 pb-1.5 text-xs text-muted-foreground wrap-anywhere">{error}</div> : null}
		{children}
	</div>;
}
