import { Bot, ChevronRight } from "@/components/app-icons";
import { useTranslation } from "react-i18next";

/** Before a session's tab: the outside bot that drives it through its Cloud key ("Grok Bot › Worker 1"). Nothing for any other session. */
export function SessionOwnerCrumb({ ownerName }: { ownerName?: string }) {
	return ownerName ? <OwnerCrumb name={ownerName} /> : null;
}

function OwnerCrumb({ name }: { name: string }) {
	const { t } = useTranslation();
	return (
		<nav aria-label={t("common.breadcrumb")} className="flex min-w-0 max-w-48 shrink items-center gap-1 pl-1 pr-1" data-bot-session-crumb="">
			<span className="flex min-w-0 shrink items-center gap-2 px-2 text-sm font-medium" title={name}>
				<Bot aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
				<span className="min-w-0 truncate">{name}</span>
			</span>
			<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
		</nav>
	);
}
