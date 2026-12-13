import { Check, Globe, Lock } from "@/components/app-icons";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import type { CloudCpShareRole } from "../../lib/cloud-cp";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Skeleton } from "../ui/skeleton";
import { SETTINGS_MENU_ROW, SETTINGS_MENU_SURFACE, SettingsMenuTrigger } from "../settings/SettingsMenuTrigger";
import { AccessMenu } from "./AccessMenu";
import type { ShareModeCap, ShareScope } from "./accessLabels";
import { actualLinkCap, anyoneSentence, expiryText, isTrustedLink, type LinkAccess } from "./linkAccess";

const LINK_CAPS: readonly ShareModeCap[] = ["read-only", "standard"];
/** A link made before links stopped offering Trusted shows it, checked; choosing another cap replaces the link. */
const TRUSTED_LINK_CAPS: readonly ShareModeCap[] = ["read-only", "standard", "trusted"];

/**
 * General access: who the link lets in, as one sentence under the choice.
 * "Only people with access" or "Anyone with the link"; with a link, what it
 * lets people do, when it ends, and how many other links are live. Drawn as
 * Settings rows: the sentence beside the choice, then the link's end beside
 * its access.
 */
export function GeneralAccessCard({ scope, access, restricted, locale, label = true, onTurnOn, onTurnOff, onChangeRole, onOpenSettings }: {
	scope: ShareScope;
	access: LinkAccess;
	/** The sentence for "Only people with access" in this workspace. */
	restricted: string;
	locale: string;
	/** "General access" over the card; off where a section heading says it. */
	label?: boolean;
	onTurnOn: () => void;
	onTurnOff: () => void;
	onChangeRole: (next: { role: CloudCpShareRole; modeCap: ShareModeCap }) => void;
	onOpenSettings: () => void;
}) {
	const { t } = useTranslation();
	const sentenceId = useId();
	const link = access.broadest;
	const busy = access.turnOn.isPending || access.turnOff.isPending || access.replace.isPending;
	const others = access.links.length - 1;
	const sentence = link ? anyoneSentence(t, scope, link.role) : restricted;
	// A whole-project link opens this session too, whatever this session's own setting says.
	const viaProject = !link && access.projectLinks.length > 0;
	return (
		<section className="flex flex-col gap-1.5" aria-label={t("share.generalAccess")} data-share-general-access={link ? "anyone" : "restricted"}>
			{label ? <p className="text-xs text-muted-foreground">{t("share.generalAccess")}</p> : null}
			<div className={cn("settings-grouped-rows flex flex-col", busy && "opacity-70")} aria-busy={busy || undefined}>
				{access.loading ? (
					<div className="settings-row-bar" aria-busy="true">
						<div className="flex min-w-0 flex-1 flex-col gap-1.5 py-1">
							<Skeleton className="h-3 w-56 rounded" />
							<Skeleton className="h-3 w-36 rounded" />
						</div>
					</div>
				) : (
					<>
						{/* Multi-line text puts the control on its first line, so it never floats between lines. */}
						<div className="settings-row-bar items-start">
							<p id={sentenceId} className="min-w-0 flex-1 text-pretty text-control leading-5 text-settings-muted" data-general-access-sentence="">
								{viaProject ? t("share.twoSentences", { first: sentence, second: t("share.general.projectLinkToo") }) : sentence}
							</p>
							<DropdownMenu modal={false}>
								<DropdownMenuTrigger asChild disabled={busy}>
									<SettingsMenuTrigger
										type="button"
										className="-my-1"
										aria-describedby={sentenceId}
										data-general-access-menu=""
									>
										<span className="truncate">{link ? t("share.general.anyone") : t("share.general.restricted")}</span>
									</SettingsMenuTrigger>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end" className={cn(SETTINGS_MENU_SURFACE, "w-72")}>
									<AudienceOption
										icon={<Lock />}
										label={t("share.general.restricted")}
										description={t("share.general.restrictedOption")}
										selected={!link}
										onSelect={() => {
											if (link) onTurnOff();
										}}
									/>
									<AudienceOption
										icon={<Globe />}
										label={t("share.general.anyone")}
										description={t("share.general.anyoneOption")}
										selected={Boolean(link)}
										onSelect={() => {
											if (!link) onTurnOn();
										}}
									/>
								</DropdownMenuContent>
							</DropdownMenu>
						</div>
						{link ? (
							<div className="settings-row-bar items-start">
								<p className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1 text-control leading-5 text-settings-muted">
									<span>{expiryText(t, link, locale)}</span>
									{others > 0 ? <span>{`· ${t("share.general.andMore", { count: others })}`}</span> : null}
									<span aria-hidden="true">·</span>
									<Button type="button" variant="link" className="text-control text-settings-muted no-underline hover:text-foreground hover:underline" onClick={onOpenSettings} data-share-link-settings="">
										{t("share.general.linkSettings")}
									</Button>
								</p>
								<AccessMenu
									role={link.role}
									modeCap={actualLinkCap(link.role, link.modeCap)}
									scope={scope}
									caps={isTrustedLink(link) ? TRUSTED_LINK_CAPS : LINK_CAPS}
									onChange={onChangeRole}
									disabled={busy}
									describedBy={sentenceId}
									className="-my-1"
								/>
							</div>
						) : null}
					</>
				)}
			</div>
		</section>
	);
}

function AudienceOption({ icon, label, description, selected, onSelect }: {
	icon: React.ReactNode;
	label: string;
	description: string;
	selected: boolean;
	onSelect: () => void;
}) {
	return (
		<DropdownMenuItem onSelect={onSelect} className={cn(SETTINGS_MENU_ROW, "flex items-start gap-2", selected && "bg-interactive-active text-foreground")} aria-checked={selected} role="menuitemradio">
			<span className="mt-0.5 flex">{icon}</span>
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="text-foreground">{label}</span>
				<span className="text-xs text-muted-foreground">{description}</span>
			</span>
			{selected ? <Check className="mt-0.5 text-foreground!" aria-hidden="true" /> : null}
		</DropdownMenuItem>
	);
}
