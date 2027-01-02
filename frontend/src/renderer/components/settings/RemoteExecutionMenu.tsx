import { useTranslation } from "react-i18next";
import { CLOUD_ACCESS_LEVELS, type CloudAccessLevel } from "../../lib/account-remote-hosts";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { SettingsMenuTrigger } from "./SettingsMenuTrigger";

/** What Cloud agents may do on a saved host. A server without the desktop app can only be set from here. */
export function RemoteExecutionMenu({ label, level, disabled, onChange }: {
	label: string;
	level: CloudAccessLevel;
	disabled: boolean;
	onChange: (level: CloudAccessLevel) => void;
}) {
	const { t } = useTranslation();
	const current = t("remote.hostExecution", { level: t(`remote.cloudAgents.${level}`) });
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild disabled={disabled}>
				<SettingsMenuTrigger type="button" variant="ghost" aria-label={`${current}, ${label}`}>
					<span className="min-w-0 truncate">{current}</span>
				</SettingsMenuTrigger>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-96 max-h-(--radix-dropdown-menu-content-available-height)! overflow-y-auto!" collisionPadding={8}>
				<p className="px-2 py-1.5 text-pretty text-xs break-words text-muted-foreground">{t("remote.hostExecutionDescription", { label })}</p>
				<DropdownMenuSeparator />
				<DropdownMenuRadioGroup value={level} onValueChange={(next) => { if (next !== level) onChange(next as CloudAccessLevel); }}>
					{CLOUD_ACCESS_LEVELS.map((option) => (
						<DropdownMenuRadioItem key={option} value={option} className="items-start">
							<span className="min-w-0 flex-1">
								<span className="block text-foreground">{t(`remote.cloudAgents.${option}`)}</span>
								<span className="block text-pretty text-xs text-muted-foreground">{t(`remote.cloudAgents.${option}Description`)}</span>
								{option === "start" ? <span className="mt-0.5 block text-pretty text-xs text-muted-foreground">{t("remote.cloudAgents.needsApp")}</span> : null}
								{option === "full" ? <span className="mt-0.5 block text-pretty text-xs text-warning">{t("remote.cloudAgents.fullWarning")}</span> : null}
							</span>
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
