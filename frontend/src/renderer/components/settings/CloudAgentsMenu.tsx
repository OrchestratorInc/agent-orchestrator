import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { useHostPlatform } from "../../hooks/useHostPlatform";
import { CLOUD_ACCESS_LEVELS, type CloudAccessLevel } from "../../lib/account-remote-hosts";
import { Badge } from "../ui/badge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { SettingsMenuTrigger } from "./SettingsMenuTrigger";

/** What Cloud agents may do on a saved host. A server without the desktop app can only be set from here. */
export function CloudAgentsMenu({ hostId, label, level, disabled, onChange }: {
	hostId: string;
	label: string;
	level: CloudAccessLevel;
	disabled: boolean;
	onChange: (level: CloudAccessLevel) => void;
}) {
	const { t } = useTranslation();
	const platform = useHostPlatform(hostId);
	const current = t("remote.hostCloudAgents", { level: t(`remote.cloudAgents.${level}`) });
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild disabled={disabled}>
				<SettingsMenuTrigger type="button" variant="ghost" aria-label={`${current}, ${label}`}>
					<span className="min-w-0 truncate">{current}</span>
				</SettingsMenuTrigger>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-80">
				<DropdownMenuRadioGroup value={level} onValueChange={(next) => { if (next !== level) onChange(next as CloudAccessLevel); }}>
					{CLOUD_ACCESS_LEVELS.map((option) => {
						const needsMac = option === "start" && platform !== "darwin";
						const unavailable = needsMac && platform !== undefined;
						return (
							<Fragment key={option}>
								<DropdownMenuRadioItem value={option} disabled={unavailable} className="items-start">
									<span className="min-w-0 flex-1">
										<span className="flex items-center gap-2 text-foreground">
											{t(`remote.cloudAgents.${option}`)}
											{option === "start" && !needsMac ? <Badge variant="outline">{t("remote.cloudAgents.recommended")}</Badge> : null}
										</span>
										{unavailable ? null : <span className="block text-pretty text-xs text-muted-foreground">{t(`remote.cloudAgents.${option}Description`)}</span>}
										{needsMac && !unavailable ? <span className="mt-0.5 block text-pretty text-xs text-muted-foreground">{t("remote.cloudAgents.needsMac")}</span> : null}
										{option === "full" ? <span className="mt-0.5 block text-pretty text-xs text-warning">{t("remote.cloudAgents.fullWarning")}</span> : null}
									</span>
								</DropdownMenuRadioItem>
								{/* Outside the row, whose disabled fade would make the reason hard to read. */}
								{unavailable ? <p className="-mt-1.5 px-2 pb-1.5 text-pretty text-xs text-muted-foreground">{t("remote.cloudAgents.needsMac")}</p> : null}
							</Fragment>
						);
					})}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
