import { useTranslation } from "react-i18next";
import { ChevronDown } from "@/components/app-icons";
import type { CloudCpSlackConnection } from "../lib/cloud-cp";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";

/** Adds an orchestrator to Slack, in the workspace picked when there are several. */
export function SlackAddButton({ connections, label, loading, variant, onAdd }: {
	/** Those Slack still accepts. */
	connections: CloudCpSlackConnection[];
	label?: string;
	loading: boolean;
	variant: "primary" | "secondary";
	onAdd: (teamId: string) => void;
}) {
	const { t } = useTranslation();
	const [only, ...others] = connections;
	if (others.length === 0) {
		return <Button aria-label={label} disabled={!only} loading={loading} onClick={() => onAdd(only.teamId)} size="sm" type="button" variant={variant}>{t("settings.slack.add")}</Button>;
	}
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button aria-label={label} loading={loading} size="sm" type="button" variant={variant}>{t("settings.slack.add")}<ChevronDown aria-hidden="true" className="size-icon-sm" /></Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
				{connections.map(({ teamId, teamName }) => <DropdownMenuItem key={teamId} onSelect={() => onAdd(teamId)}>{teamName}</DropdownMenuItem>)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
