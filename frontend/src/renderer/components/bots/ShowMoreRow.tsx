import { ChevronDown } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";

/** How many rows a list in a bot's panel shows before Show more. */
export const BOT_PANEL_LIST_LIMIT = 5;

/** The last row of a capped list in a bot's panel: shows the rest, then hides them again. */
export function ShowMoreRow({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
	const { t } = useTranslation();
	return (
		<li>
			<Button
				type="button"
				variant="ghost"
				size="none"
				aria-expanded={expanded}
				className="flex min-h-10 w-full items-center justify-start gap-2.5 rounded-none px-3 text-sm text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
				onClick={onToggle}
			>
				<ChevronDown aria-hidden="true" className={cn("size-icon-sm shrink-0 transition-transform", expanded && "rotate-180")} />
				{expanded ? t("shell.showLess") : t("shell.showMore")}
			</Button>
		</li>
	);
}
