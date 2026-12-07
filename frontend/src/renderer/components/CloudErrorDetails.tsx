import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

/** The raw control-plane error behind a short explanation, folded away until asked for. */
export function CloudErrorDetails({ detail, className }: { detail?: string; className?: string }) {
	const { t } = useTranslation();
	if (!detail) return null;
	return (
		<details className={cn("w-full text-left text-xs text-muted-foreground", className)}>
			<summary className="cursor-pointer select-none">{t("cloudError.details")}</summary>
			<pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono text-xs select-text">
				{detail}
			</pre>
		</details>
	);
}
