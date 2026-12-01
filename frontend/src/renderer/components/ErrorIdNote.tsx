import { Check, Copy } from "@/components/app-icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatErrorId, parseErrorId } from "../../../../packages/shared/telemetry/error-id";
import { aoBridge } from "../lib/bridge";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

/**
 * A failure's error ID, shown grouped (1-418-0001-21) as secondary text under
 * the message it belongs to, so it can be read aloud, selected, or copied into
 * a bug report. It renders nothing when there is no valid ID, which is every
 * failure from a daemon that predates error IDs.
 */
export function ErrorIdNote({
	errorId,
	className,
	copyable = true,
}: {
	errorId?: string | null;
	className?: string;
	/** False where the surrounding surface is itself one click target. */
	copyable?: boolean;
}) {
	const { t } = useTranslation();
	const [copied, setCopied] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (timer.current !== null) clearTimeout(timer.current);
	}, []);
	const id = parseErrorId(errorId);
	if (!id) return null;
	const grouped = formatErrorId(id);
	const copy = async () => {
		try {
			await aoBridge.clipboard.writeText(grouped);
		} catch {
			// A failed copy claims nothing; the ID is still selectable.
			return;
		}
		setCopied(true);
		if (timer.current !== null) clearTimeout(timer.current);
		timer.current = setTimeout(() => setCopied(false), 1_500);
	};
	const copyLabel = copied ? t("errorId.copied") : t("errorId.copy");
	return (
		<p data-testid="error-id" className={cn("flex items-center gap-1 text-xs leading-snug text-muted-foreground", className)}>
			<span>{t("errorId.label")}</span>
			<span className="select-text font-mono tabular-nums">{grouped}</span>
			{copyable ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button aria-label={copyLabel} onClick={() => void copy()} size="icon-xs" type="button" variant="quiet">
							{copied ? <Check aria-hidden="true" className="size-3 text-success" /> : <Copy aria-hidden="true" className="size-3" />}
						</Button>
					</TooltipTrigger>
					<TooltipContent side="top">{copyLabel}</TooltipContent>
				</Tooltip>
			) : null}
		</p>
	);
}
